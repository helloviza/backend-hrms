import express from "express";
import { sbtResendHandler, sbtResendPreviewHandler } from "../services/bookingEmails/sbtResend.js";
import mongoose from "mongoose";
import { userNames, isRawId, TRAVEL_DESK_NAME, personName } from "../services/actorNames.js";
import { randomUUID } from "crypto";
import { requireAuth } from "../middleware/auth.js";
import { requireAdmin } from "../middleware/rbac.js";
import { requirePlatformAdmin } from "../middleware/requirePlatformAdmin.js";
import { requireWorkspace } from "../middleware/requireWorkspace.js";
import { getActiveMembership } from "../services/activeMembership.js";
import { sbtLogger } from "../utils/logger.js";
import SBTHotelBooking from "../models/SBTHotelBooking.js";
import SBTQuote from "../models/SBTQuote.js";
import { reconcileQuoteShadow } from "../utils/priceRecon.js";
import SBTRequest from "../models/SBTRequest.js";
import SBTConfig from "../models/SBTConfig.js";
import { generateHotelVoucher, getBookingDetail } from "../services/tbo.hotel.service.js";
import User from "../models/User.js";
import CustomerWorkspace from "../models/CustomerWorkspace.js";
import { sendMail } from "../utils/mailer.js";
import { logTBOCall } from "../utils/tboFileLogger.js";
import { scopedFindById } from "../middleware/scopedFindById.js";
import { isSuperAdmin } from "../middleware/isSuperAdmin.js";
import { requireFeature } from "../middleware/requireFeature.js";
import { applyMarginWithFloor, hotelMarginBase, violatesRspFloor } from "../utils/margin.js";
import {
  resolveMargin,
  marginRecord,
  hotelCountries,
  hotelHomes,
  hotelCodeOfBookingCode,
  isInternationalCountry,
} from "../services/sbtMargin.js";
import { getTBOToken, logoutTBO } from "../services/tbo.auth.service.js";
import { withTBOSessionRetry } from "../services/tbo.session.helper.js";
import { getCompanySettings } from "../utils/companySettings.js";
import {
  hotelAuthHeader,
  fetchCityList,
  getCachedCountryList,
  validatePaxRooms,
  hotelNameIndex,
  PRIORITY_COUNTRY_CODES,
  HOTEL_SESSION_TTL_MS,
  tidyCityName,
} from "../services/tbo.hotel.shared.js";
import { normalizeSearch } from "../jobs/static-data-refresh.js";
import { searchHotels, isHotelSearchError, type HotelSearchPending } from "../services/tbo.hotel.search.service.js";
import SBTHotelSearchLate from "../models/SBTHotelSearchLate.js";
import { fetchHotelImages, fetchHotelDetails } from "../services/tbo.hotel.details.service.js";
import {
  areasRebuildStatus,
  hotelDetailsSyncStatus,
  rememberHotelDetails,
  startAreasRebuildInBackground,
  startHotelDetailsSyncInBackground,
} from "../services/hotelDetailsSync.js";
import { searchHotelCatalog } from "../services/hotelCatalogSearch.js";
import {
  areaSuggestions,
  hotelAreaSearchEnabled,
  hotelsNearPoint,
  isDemoUser,
  mainCountry,
  nearHotelMeta,
  AREA_SEARCH_MAX_HOTELS,
  type NearHotel,
  parseAreaInput,
  type AreaSuggestion,
} from "../services/hotelAreaSearch.js";
import { fuzzyCities, type FuzzyCity } from "../services/hotelCityFuzzy.js";
import { parseTBODate } from "../lib/tbo-date.js";
import ManualDateChangeRequest from "../models/ManualDateChangeRequest.js";
import {
  deriveStateFromBookResponse,
  deriveStateFromVoucherResponse,
} from "../utils/tboBookingStateMapper.js";
import { runDeferredStatusCheck } from "../jobs/deferred-status-check.js";
import { BLOCKED_CORPORATE_PANS } from "../config/corporate-pan-blocklist.js";
import { maybeRouteToDemoSimulator } from "../utils/demoSimulator.js";
import { simulateTestHotelBook } from "../utils/testSimulator.js";
import { assertSupplierWriteAllowed, isHouseSbtMember, isHouseTestCheckout, ownTestBookingsClause } from "../services/houseSbt.js";
import {
  callerScope,
  sbtBookerGuards,
  paymentGate,
  createOrderHandler,
  verifyHandler,
  paymentFactsForSave,
  latestHotelQuoteFor,
  requireSBTStaffDirect,
  loadScopedQuote,
} from "../services/sbtPaymentGate.js";
import { bookableRequest, markRequestBooked } from "../services/sbtRequestBooking.js";
import {
  customerRoom,
  customerHotelResults,
  customerHotelBooking,
  policiesWithoutAmounts,
  stripHotelCost,
} from "../services/sbtQuote.js";
import { guestsForSave } from "../services/bookingEmails/hotelGuests.js";
import {
  registerFulfilHandlers,
  createCheckoutHandler,
  payCheckoutHandler,
  retryCheckoutHandler,
  getCheckoutHandler,
} from "../services/sbtFulfil.js";
import { TBO_URLS } from "../config/tboUrls.js";
import { markHotelBookUncertain, tboTraceIdOf } from "../services/sbtHotelUncertain.js";
import { hotelBookingRefundable, hotelCancelNow, tboRoomRefundable } from "../services/sbtHotelRefund.js";
import { stripSbtGstIfUnregistered } from "../utils/customerGst.js";
import { supplierGstOf } from "../services/companyGst.js";
import {
  recordHotelSearch, searchedAtOf, hotelBookingCodeOpen, forgetHotelBookingCode, internationalOf,
} from "../services/sbtSessionAge.js";
import SBTHotelRefund from "../models/SBTHotelRefund.js";
import { serviceFeeOf } from "../services/sbtFlightCancel.js";
import { hotelExpectedRefund } from "../services/sbtRefundExpected.js";
import {
  tboHotelCancelGuard, recordPlumboxHotelCancel, confirmHotelRefund, hotelRefundCalc,
  ALREADY_CANCELLED_TEXT, PARTLY_CANCELLED_TEXT,
} from "../services/sbtHotelTboSync.js";
import { refuseMaskedIdentityBody } from "../services/identityPiiAccess.js";

// TBO cert Item 31 — TBO recommends ≥120s before calling GetBookingDetail.
const DEFERRED_STATUS_CHECK_DELAY_MS = 120_000;

// ── Mock data (TBO_ENV=mock) ─────────────────────────────────────────────
const MOCK_CITIES = [
  { CityCode: "100537", CityName: "Mumbai", CountryCode: "IN", CountryName: "India" },
  { CityCode: "100077", CityName: "Delhi", CountryCode: "IN", CountryName: "India" },
  { CityCode: "100217", CityName: "Bangalore", CountryCode: "IN", CountryName: "India" },
  { CityCode: "100418", CityName: "Chennai", CountryCode: "IN", CountryName: "India" },
  { CityCode: "100290", CityName: "Hyderabad", CountryCode: "IN", CountryName: "India" },
  { CityCode: "100364", CityName: "Kolkata", CountryCode: "IN", CountryName: "India" },
  { CityCode: "100447", CityName: "Pune", CountryCode: "IN", CountryName: "India" },
  { CityCode: "100158", CityName: "Goa", CountryCode: "IN", CountryName: "India" },
];

const MOCK_HOTEL_RESULTS = [
  {
    HotelCode: "MOCK001",
    HotelName: "Mock Grand Hotel",
    StarRating: 5,
    Address: "123 Mock Street",
    Latitude: 19.076,
    Longitude: 72.877,
    HotelPicture: "",
    Rooms: [
      {
        RoomIndex: 1,
        RoomTypeName: "Deluxe Room",
        RatePlanCode: "RP001",
        Price: { RoomPrice: 4500, Tax: 810, TotalFare: 5310, Currency: "INR" },
        MealType: "Breakfast Included",
        IsRefundable: true,
      },
    ],
    cheapestFare: 5310,
  },
  {
    HotelCode: "MOCK002",
    HotelName: "Mock Business Inn",
    StarRating: 3,
    Address: "456 Mock Avenue",
    Latitude: 19.082,
    Longitude: 72.881,
    HotelPicture: "",
    Rooms: [
      {
        RoomIndex: 1,
        RoomTypeName: "Standard Room",
        RatePlanCode: "RP002",
        Price: { RoomPrice: 2200, Tax: 396, TotalFare: 2596, Currency: "INR" },
        MealType: "Room Only",
        IsRefundable: false,
      },
    ],
    cheapestFare: 2596,
  },
];

const router = express.Router();
router.use(requireAuth);
// A masked passport / DOB / PAN ("****4567", "••••-••-••") is refused on
// every write of this router before anything else runs — before the payment
// gate, the checkout, the wallet and every supplier call
// (services/identityPiiAccess.ts refuseMaskedIdentityBody).
router.use(refuseMaskedIdentityBody);
router.use(requireWorkspace);

// ─── READ-ONLY BOOKING ROUTES (no feature gate) ──────────────────────────────
// Users must always be able to see their past bookings regardless of whether
// hotelBookingEnabled is on — the feature gate only blocks new booking actions.

const getHotelBookingsHandler = async (req: any, res: any) => {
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
      bookings = await SBTHotelBooking.find({ workspaceId: req.workspaceObjectId, ...demoClause }).sort({ createdAt: -1 }).lean();
    } else {
      bookings = await SBTHotelBooking.find({ userId: rawId, ...demoClause }).sort({ createdAt: -1 }).lean();
    }

    // GAP-36c: on-read expiry — HELD bookings past lastCancellationDate (or lastVoucherDate fallback) flip to EXPIRED
    const now = new Date();
    const expiredIds = (bookings as any[])
      .filter((b) =>
        b.status === "HELD" && (
          (b.lastCancellationDate && new Date(b.lastCancellationDate) < now) ||
          (!b.lastCancellationDate && b.lastVoucherDate && new Date(b.lastVoucherDate) < now)
        )
      )
      .map((b) => b._id);
    if (expiredIds.length > 0) {
      await SBTHotelBooking.updateMany({ _id: { $in: expiredIds } }, { $set: { status: "EXPIRED" } });
      for (const b of bookings as any[]) {
        if (expiredIds.some((id: any) => String(id) === String(b._id))) b.status = "EXPIRED";
      }
    }

    res.json({ ok: true, bookings: (bookings as any[]).map(customerHotelBooking) });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Failed to list hotel bookings";
    sbtLogger.error("Hotel bookings list failed", { userId: req.user?.id, error: msg });
    res.status(500).json({ error: msg });
  }
};

router.get("/bookings", requireSBT, getHotelBookingsHandler);
router.get("/my-bookings", requireSBT, getHotelBookingsHandler);

// GET /api/sbt/hotels/landing-config — recents/promos slot mode + active hotel promos.
// Feeds the "Recent stays" landing slot. Reads the same SBTConfig "offers" doc that the
// admin SBTOfferManager writes (hotel array), filtered to enabled offers. Placed before the
// hotelBookingEnabled feature gate so the (cosmetic) landing slot loads for any SBT user.
router.get("/landing-config", requireSBT, async (_req: any, res: any) => {
  try {
    const [modeDoc, offersDoc] = await Promise.all([
      SBTConfig.findOne({ key: "landing-recents-mode" }).lean(),
      SBTConfig.findOne({ key: "offers" }).lean(),
    ]);
    const cfg = (modeDoc?.value as any) ?? {};
    const offers = (offersDoc?.value as any) ?? {};
    const promos = (Array.isArray(offers.hotel) ? offers.hotel : []).filter((o: any) => o?.enabled);
    res.json({ ok: true, enabled: cfg.enabled ?? true, mode: cfg.mode ?? "hybrid", promos });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// ─── BOOKING FEATURE GATE ────────────────────────────────────────────────────
// All routes below require hotelBookingEnabled = true on the workspace.
router.use(requireFeature("hotelBookingEnabled"));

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
    if (!am || !am.flags.sbtEnabled) {
      return res.status(403).json({ error: "SBT access not enabled for this account" });
    }
    next();
  } catch {
    return res.status(500).json({ error: "Authorization check failed" });
  }
}

// ─── Travel-mode / booking-type guard for hotels ─────────────────────────────
async function requireHotelAccess(req: any, res: any, next: any) {
  try {
    if (isPrivilegedSBTUser(req)) return next();

    const am = await getActiveMembership(req);

    if (!am) return res.status(401).json({ error: "User not found" });

    // Check user-level sbtBookingType (in the session's company)
    if (am.flags.sbtBookingType &&
        am.flags.sbtBookingType !== "hotel" &&
        am.flags.sbtBookingType !== "both") {
      return res.status(403).json({
        error: "Hotel booking not permitted for your account",
        code: "HOTEL_ACCESS_DENIED",
      });
    }

    // Check workspace-level travelMode
    if (am.customerId) {
      const workspace = await CustomerWorkspace.findOne({ customerId: am.customerId })
        .select("travelMode")
        .lean();

      if (workspace?.travelMode === "FLIGHTS_ONLY") {
        return res.status(403).json({
          error: "Hotel booking not enabled for your company",
          code: "COMPANY_HOTEL_ACCESS_DENIED",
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

// ─── In-memory caches ────────────────────────────────────────────────────────
// hotelAuthHeader, hotelStaticAuthHeader, cityCache, CITY_CACHE_TTL,
// HOTEL_SESSION_TTL_MS now live in services/tbo.hotel.shared.ts.

const searchCache = new Map<string, { data: unknown; ts: number }>();

// BookingCode session age (40 min, TBO Op Rule 7): when each BookingCode's
// search ran is stored in Mongo (services/sbtSessionAge.ts), not in memory, so
// an App Runner restart or a second instance does not lose it (2026-12-14).
// Checked at /prebook, validate-before-payment and /book (backstop); the
// checkout handler checks the quote's copy before any money moves.
function validateBookingCodeAge(bookingCode: string): Promise<boolean> {
  return hotelBookingCodeOpen(bookingCode);
}

// Domestic / international of each BookingCode (and hotel code) as /search or
// /rooms classified it on the server (hotel / city master), so /prebook prices
// the room the way it was shown. Stored in Mongo with the search time
// (models/SBTSupplierSearch.ts, services/sbtSessionAge.ts recordHotelSearch),
// like the BookingCode timestamps: a restart or a second instance sees it.

/** Server-side domestic / international for a BookingCode or hotel: what
 *  search saw, else the hotel master; unknown → international. */
async function bookingCodeIsInternational(bookingCode: string, hotelCode?: unknown): Promise<boolean> {
  const seen = bookingCode ? await internationalOf("HOTEL", bookingCode) : null;
  if (typeof seen === "boolean") return seen;
  const code = String(hotelCode ?? "") || hotelCodeOfBookingCode(bookingCode);
  const seenHotel = await internationalOf("HOTEL_CODE", code);
  if (typeof seenHotel === "boolean") return seenHotel;
  const countries = await hotelCountries([code]);
  return isInternationalCountry(countries.get(code));
}

// ─── GAP-40: Shared booking validation (single source of truth) ───────────────
// Called by both /validate-before-payment and /book. Returns all errors at once
// (collect-all, not first-fail) so the frontend can display every issue together.

interface ValidationError {
  field: string;
  code: string;
  message: string;
}

interface BookingValidationPayload {
  hotelRoomsDetails: any[];
  validationFlags: any;
  guestNationality: string;
  isRefundable: boolean;
  isVoucherBooking: boolean;
  departureTransport?: any;
  arrivalTransport?: any;
  isPackageFare?: boolean;
  // True when the user has toggled "Corporate" on the payment page (international only).
  isCorporateBooking?: boolean;
  // User-entered Corporate PAN (only when isCorporateBooking=true).
  corporatePAN?: string;
  destinationCountryCode?: string;
  gstInfo?: { gstin?: string; [key: string]: any };
}

const PAN_REGEX = /^[A-Z]{5}[0-9]{4}[A-Z]$/;

function validateBookingCriteria(p: BookingValidationPayload): ValidationError[] {
  const errors: ValidationError[] = [];
  const vf = p.validationFlags ?? {};
  const rooms: any[] = p.hotelRoomsDetails ?? [];
  // PAN gating is driven by HOTEL DESTINATION country, not guest nationality.
  // TBO confirmed (2026-05-05): domestic India hotels never require PAN regardless of guest passport.
  const isDomesticHotel = String(p.destinationCountryCode || "IN").toUpperCase() === "IN";
  const isInternationalHotel = !isDomesticHotel;

  const fp = (ri: number, pi: number, field: string) =>
    `HotelRoomsDetails[${ri}].Guests[${pi}].${field}`;

  // Flatten with room/index context for field paths
  const allIndexed: Array<{ g: any; ri: number; pi: number }> = rooms.flatMap((room: any, ri: number) =>
    (room?.Guests ?? room?.HotelPassenger ?? []).map((g: any, pi: number) => ({ g, ri, pi }))
  );
  const adults = allIndexed.filter(({ g }) => Number(g?.PaxType) === 1);
  const children = allIndexed.filter(({ g }) => Number(g?.PaxType) === 2);

  // ── Room occupancy limits ──
  for (let ri = 0; ri < rooms.length; ri++) {
    const rg: any[] = rooms[ri]?.Guests ?? rooms[ri]?.HotelPassenger ?? [];
    const ac = rg.filter((g: any) => Number(g?.PaxType) === 1).length;
    const cc = rg.filter((g: any) => Number(g?.PaxType) === 2).length;
    if (ac < 1) errors.push({ field: `HotelRoomsDetails[${ri}]`, code: "ROOM_NO_ADULTS", message: `Room ${ri + 1}: at least 1 adult is required.` });
    if (ac > 4) errors.push({ field: `HotelRoomsDetails[${ri}]`, code: "ROOM_TOO_MANY_ADULTS", message: `Room ${ri + 1}: maximum 4 adults per room.` });
    if (cc > 3) errors.push({ field: `HotelRoomsDetails[${ri}]`, code: "ROOM_TOO_MANY_CHILDREN", message: `Room ${ri + 1}: maximum 3 children per room.` });
  }

  // ── Rule 13: Title enum — adults only ──
  const VALID_TITLES = new Set(["Mr", "Mrs", "Miss", "Ms"]);
  for (const { g, ri, pi } of adults) {
    if (!VALID_TITLES.has(g?.Title)) {
      errors.push({ field: fp(ri, pi, "Title"), code: "TITLE_INVALID", message: "Adult title must be Mr, Mrs, Miss, or Ms." });
    }
  }

  // ── Rules 2 + 3: Name length (GAP-04) + characters + uniqueness (GAP-05) ──
  const charLimit = vf.CharLimit === true;
  const nameMinLen = charLimit ? Number(vf.PaxNameMinLength ?? 2) + 1 : 2;
  const nameMaxLen = charLimit ? Number(vf.PaxNameMaxLength ?? 50) : 50;
  const spaceAllowed = vf.SpaceAllowed !== false;
  const specialCharAllowed = vf.SpecialCharAllowed !== false;
  const samePaxNameAllowed = vf.SamePaxNameAllowed === true;
  let nameCharClass = "a-zA-Z";
  if (spaceAllowed) nameCharClass += "\\s";
  if (specialCharAllowed) nameCharClass += "'\\-";
  const nameCharRegex = new RegExp(`^[${nameCharClass}]+$`);
  const nameAllowedDesc = ["letters", ...(spaceAllowed ? ["spaces"] : []), ...(specialCharAllowed ? ["hyphens", "apostrophes"] : [])].join(", ");
  const adultNameSeen = new Set<string>();

  for (const { g, ri, pi } of adults) {
    const fn = String(g?.FirstName || "").trim();
    const ln = String(g?.LastName || "").trim();
    for (const [val, fieldName] of [[fn, "FirstName"] as [string, string], [ln, "LastName"] as [string, string]]) {
      if (val.length < nameMinLen) {
        errors.push({ field: fp(ri, pi, fieldName), code: "NAME_TOO_SHORT", message: `${fieldName === "FirstName" ? "First" : "Last"} name must be at least ${nameMinLen} characters.` });
      } else if (val.length > nameMaxLen) {
        errors.push({ field: fp(ri, pi, fieldName), code: "NAME_TOO_LONG", message: `${fieldName === "FirstName" ? "First" : "Last"} name must be at most ${nameMaxLen} characters.` });
      } else if (!nameCharRegex.test(val)) {
        errors.push({ field: fp(ri, pi, fieldName), code: "NAME_CHARS_INVALID", message: `Guest names can only contain ${nameAllowedDesc}.` });
      }
    }
    if (!samePaxNameAllowed) {
      const key = `${fn.toLowerCase()}|${ln.toLowerCase()}`;
      if (key !== "|" && adultNameSeen.has(key)) {
        errors.push({ field: fp(ri, pi, "FirstName"), code: "DUPLICATE_NAME", message: "Two adult guests share the same name, which is not permitted for this property." });
      }
      adultNameSeen.add(key);
    }
  }

  // ── Rule 5: Child validation — age range + forbidden fields (GAP-09a, 9b) ──
  // PAN is permitted on children for international hotels (backend copies lead's PAN onto every passenger
  // per TBO confirmation 2026-05-05) — so PAN is NOT in this forbidden list.
  const FORBIDDEN_CHILD_FIELDS = ["Phoneno", "Email", "PassportNo"];
  for (const { g, ri, pi } of children) {
    const age = Number(g?.Age);
    if (!age || age < 1 || age > 12) {
      errors.push({ field: fp(ri, pi, "Age"), code: "CHILD_AGE_INVALID", message: `Child age must be between 1 and 12. Received: ${g?.Age ?? "none"}.` });
    }
    for (const f of FORBIDDEN_CHILD_FIELDS) {
      if (g[f] !== undefined && g[f] !== null && String(g[f]).trim() !== "") {
        errors.push({ field: fp(ri, pi, f), code: "CHILD_FIELDS_NOT_ALLOWED", message: `Field '${f}' must not be set for child passengers.` });
      }
    }
  }

  // ── Rule 4: PAN logic — driven by HOTEL DESTINATION (TBO confirmation 2026-05-05) ──
  //   Domestic India hotel  → no PAN required for any guest.
  //   International hotel   → Lead PAN required; backend copies it onto every passenger.
  //                           Corporate booking additionally requires Corporate PAN.
  if (isInternationalHotel) {
    const leadAdult = adults.find(({ g }) => g?.LeadPassenger === true) ?? adults[0];
    const leadAdultPAN = String(leadAdult?.g?.PAN || "").trim().toUpperCase();
    const leadAdultRi = leadAdult?.ri ?? 0;
    const leadAdultPi = leadAdult?.pi ?? 0;

    if (!leadAdultPAN) {
      errors.push({
        field: fp(leadAdultRi, leadAdultPi, "PAN"),
        code: "PAN_REQUIRED",
        message: "Lead adult PAN is required for international hotel bookings.",
      });
    } else if (!PAN_REGEX.test(leadAdultPAN)) {
      errors.push({
        field: fp(leadAdultRi, leadAdultPi, "PAN"),
        code: "PAN_FORMAT_INVALID",
        message: "Please enter a valid PAN number (format: AAAAA1234A).",
      });
    }

    // Corporate booking → Corporate PAN required, separate from lead PAN.
    if (p.isCorporateBooking) {
      const corpPAN = String(p.corporatePAN || "").trim().toUpperCase();
      if (!corpPAN) {
        errors.push({
          field: "corporatePAN",
          code: "CORPORATE_PAN_REQUIRED",
          message: "Corporate PAN is required for corporate international bookings.",
        });
      } else if (!PAN_REGEX.test(corpPAN)) {
        errors.push({
          field: "corporatePAN",
          code: "CORPORATE_PAN_FORMAT_INVALID",
          message: "Please enter a valid Corporate PAN (format: AAAAA1234A).",
        });
      } else if (BLOCKED_CORPORATE_PANS.has(corpPAN)) {
        // TBO spec lines 2782–2786: agency PAN and TBO PAN are not permitted as Corporate PAN.
        errors.push({
          field: "corporatePAN",
          code: "CORPORATE_PAN_BLOCKED",
          message:
            "This PAN cannot be used for corporate bookings. Please enter the guest " +
            "company's PAN. Agency PAN and supplier PAN are not permitted.",
        });
      }
    }
  }
  // Domestic hotels: no PAN validation, even when the property's TBO ValidationInfo
  // claims PanMandatory. TBO support confirmed (2026-05-05) those flags fire spuriously
  // for domestic stays and PAN must NOT be sent.

  // ── Rule 6: Passport — all three fields required (GAP-34) ──
  const passportMandatoryV = vf.PassportMandatory === true || vf.IsPassportRequired === true;
  if (passportMandatoryV) {
    for (const { g, ri, pi } of adults) {
      if (!String(g?.PassportNo || "").trim()) {
        errors.push({ field: fp(ri, pi, "PassportNo"), code: "PASSPORT_REQUIRED", message: "Passport number is required for this booking." });
      }
      if (!String(g?.PassportIssueDate || "").trim() || g?.PassportIssueDate === "0001-01-01T00:00:00") {
        errors.push({ field: fp(ri, pi, "PassportIssueDate"), code: "PASSPORT_ISSUE_DATE_REQUIRED", message: "Passport issue date is required for this booking." });
      }
      if (!String(g?.PassportExpDate || "").trim() || g?.PassportExpDate === "0001-01-01T00:00:00") {
        errors.push({ field: fp(ri, pi, "PassportExpDate"), code: "PASSPORT_EXP_DATE_REQUIRED", message: "Passport expiry date is required for this booking." });
      }
    }
  }

  // ── Rule 7: Nationality-destination compatibility ──
  const dest = p.destinationCountryCode || "";
  if (dest && dest !== "IN" && p.guestNationality !== "IN") {
    errors.push({ field: "guestNationality", code: "INTERNATIONAL_REQUIRES_INDIAN_NATIONALITY", message: "For international bookings, guest nationality must be Indian (IN)." });
  }

  // ── Rule 8: Hold guard — non-refundable rates cannot be held (GAP-36) ──
  // Only block when isRefundable is explicitly false; null/undefined (unknown) is allowed.
  if (!p.isVoucherBooking && p.isRefundable === false) {
    errors.push({ field: "isRefundable", code: "NON_REFUNDABLE_HOLD_FORBIDDEN", message: "This rate cannot be held. Please complete payment to confirm booking." });
  }

  // ── Rule 10: Package fare transport requirements (GAP-02, GAP-07) ──
  if (vf.PackageDetailsMandatory === true || p.isPackageFare === true) {
    if (!p.arrivalTransport?.TransportInfoId || String(p.arrivalTransport.TransportInfoId).trim() === "") {
      errors.push({ field: "arrivalTransport.TransportInfoId", code: "ARRIVAL_TRANSPORT_REQUIRED", message: "Arrival transport details are required for package fare bookings." });
    }
  }
  if (vf.DepartureDetailsMandatory === true) {
    if (!p.departureTransport?.TransportInfoId || String(p.departureTransport.TransportInfoId).trim() === "") {
      errors.push({ field: "departureTransport.TransportInfoId", code: "DEPARTURE_TRANSPORT_REQUIRED", message: "Departure transport details are required for this booking." });
    }
  }

  // ── Rule 11: GST format (defensive; audit ref P1) ──
  if (vf.GSTAllowed === true && p.gstInfo?.gstin) {
    const gstin = String(p.gstInfo.gstin).trim().toUpperCase();
    if (gstin && !/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin)) {
      errors.push({ field: "gstInfo.gstin", code: "GST_FORMAT_INVALID", message: "Please enter a valid GSTIN (format: 22AAAAA0000A1Z5)." });
    }
  }

  // ── Rule 12: Lead pax — phone + email required (single primary contact, industry-norm) ──
  // Customer provides ONE phone + ONE email; primary contact propagates to all rooms in TBO payload.
  const primaryContact = getPrimaryLeadContact(rooms);
  const primaryPhoneDigits = String(primaryContact.phone).replace(/\D/g, "");
  const primaryEmailValid = !!primaryContact.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(primaryContact.email);

  if (primaryPhoneDigits.length < 10) {
    errors.push({ field: "HotelRoomsDetails[0].Guests[0].Phone", code: "PHONE_REQUIRED", message: "Lead guest phone number must be at least 10 digits." });
  }
  if (!primaryEmailValid) {
    errors.push({ field: "HotelRoomsDetails[0].Guests[0].Email", code: "EMAIL_REQUIRED", message: "Lead guest email is required and must be valid." });
  }

  // Per-room: only flag if an explicit value is present but invalid (empty = will be filled from primary contact).
  for (let ri = 0; ri < rooms.length; ri++) {
    const rg: any[] = rooms[ri]?.Guests ?? rooms[ri]?.HotelPassenger ?? [];
    const leadPax = rg.find((g: any) => Number(g?.PaxType) === 1 && g?.LeadPassenger) ?? rg.find((g: any) => Number(g?.PaxType) === 1);
    if (!leadPax) continue;
    const leadPi = rg.indexOf(leadPax);

    const explicitPhone = String(leadPax?.Phone || leadPax?.Phoneno || "").trim();
    if (explicitPhone && explicitPhone.replace(/\D/g, "").length < 10) {
      errors.push({ field: fp(ri, leadPi, "Phone"), code: "PHONE_INVALID", message: `Room ${ri + 1} lead guest phone, if provided, must be at least 10 digits.` });
    }

    const explicitEmail = String(leadPax?.Email || "").trim();
    if (explicitEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(explicitEmail)) {
      errors.push({ field: fp(ri, leadPi, "Email"), code: "EMAIL_INVALID", message: `Room ${ri + 1} lead guest email, if provided, must be valid.` });
    }
  }

  // ── TBO cert items 24, 26, 7 — placeholder/hardcode rejection (defense-in-depth) ──
  // Audit ref: infra/audit/tbo-team-fixes-verification-2026-05-12.md
  // These rules reject the exact placeholder strings TBO flagged ("Mstr", "Child1",
  // "Guest" cloned across all paxes) even if buildRoomPassengers were to regress.
  const PLACEHOLDER_FN_PATTERNS: ReadonlyArray<RegExp> = [
    /^Child\d*$/i,
    /^Adult\d*$/i,
    /^Pax\d*$/i,
  ];
  for (const { g, ri, pi } of allIndexed) {
    const fn = String(g?.FirstName ?? "").trim();
    if (PLACEHOLDER_FN_PATTERNS.some((re) => re.test(fn))) {
      errors.push({ field: fp(ri, pi, "FirstName"), code: "FIRSTNAME_PLACEHOLDER", message: `Passenger ${pi + 1}: "${fn}" looks like a placeholder. Please enter the passenger's real first name.` });
    }
    if (fn.toLowerCase() === "test") {
      errors.push({ field: fp(ri, pi, "FirstName"), code: "FIRSTNAME_TEST_REJECTED", message: `Passenger ${pi + 1}: FirstName cannot be "test".` });
    }
    if (/\d/.test(fn)) {
      errors.push({ field: fp(ri, pi, "FirstName"), code: "FIRSTNAME_HAS_DIGITS", message: `Passenger ${pi + 1}: FirstName cannot contain digits.` });
    }
  }

  // Child Title — TBO accepts {Mr, Mrs, Miss, Ms}; for children we narrow to {Mr, Miss}
  // per cert remark 24 and the FE child-title dropdown.
  const VALID_CHILD_TITLES = new Set(["Mr", "Miss"]);
  for (const { g, ri, pi } of children) {
    if (!VALID_CHILD_TITLES.has(g?.Title)) {
      errors.push({ field: fp(ri, pi, "Title"), code: "CHILD_TITLE_INVALID", message: `Child passenger ${pi + 1}: Title must be Mr or Miss (received: ${g?.Title ?? "none"}).` });
    }
  }

  // Child FirstName / LastName — presence required (no auto-synthesis allowed).
  for (const { g, ri, pi } of children) {
    const fn = String(g?.FirstName ?? "").trim();
    const ln = String(g?.LastName ?? "").trim();
    if (fn.length < 2) {
      errors.push({ field: fp(ri, pi, "FirstName"), code: "CHILD_FIRSTNAME_REQUIRED", message: `Child passenger ${pi + 1}: First name must be at least 2 characters.` });
    }
    if (ln.length < 1) {
      errors.push({ field: fp(ri, pi, "LastName"), code: "CHILD_LASTNAME_REQUIRED", message: `Child passenger ${pi + 1}: Last name is required.` });
    }
  }

  // Cloned-"Guest" LastName detection — fires when every pax has the literal LastName
  // "Guest", which is the legacy hardcoded fallback pattern TBO flagged on item 26.
  if (allIndexed.length > 0) {
    const allLn = allIndexed.map(({ g }) => String(g?.LastName ?? "").trim().toLowerCase());
    if (allLn.every((ln) => ln === "guest")) {
      errors.push({ field: "HotelRoomsDetails", code: "LASTNAME_PLACEHOLDER_CLONE", message: "All passengers have LastName 'Guest'. Please supply real last names." });
    }
  }

  return errors;
}

/**
 * Industry-norm: customer provides ONE primary lead phone + email at booking time.
 * TBO API requires every room's lead pax to have phone + email populated.
 * Extracts the single primary contact for propagation across rooms in TBO payload.
 */
function getPrimaryLeadContact(rooms: any[]): { phone: string; email: string } {
  for (const room of rooms) {
    const guests: any[] = room?.Guests ?? room?.HotelPassenger ?? [];
    const lead = guests.find((g: any) => Number(g?.PaxType) === 1 && g?.LeadPassenger === true);
    if (lead) {
      const phone = String(lead?.Phone || lead?.Phoneno || "").trim();
      const email = String(lead?.Email || "").trim();
      if (phone || email) return { phone, email };
    }
  }
  for (const room of rooms) {
    const guests: any[] = room?.Guests ?? room?.HotelPassenger ?? [];
    for (const g of guests) {
      if (Number(g?.PaxType) === 1) {
        const phone = String(g?.Phone || g?.Phoneno || "").trim();
        const email = String(g?.Email || "").trim();
        if (phone || email) return { phone, email };
      }
    }
  }
  return { phone: "", email: "" };
}

// HotelDetails fetch + its caches (details per hotelCodes string, first image
// per hotel code) live in services/tbo.hotel.details.service.ts.

// Hotel city/code helpers, name index, pax validation, and the startup IIFE
// that pre-loads the index now live in services/tbo.hotel.shared.ts. The TBO
// search core lives in services/tbo.hotel.search.service.ts.

// ─── 1. GET /cities?q=Mumbai ─────────────────────────────────────────────────

// Phase 2: local Mongo catalog (tbocities + tbohotelmasters) read-path. The
// search itself is shared with the approval request form
// (services/hotelCatalogSearch.ts); this maps it to the SBT response shape.

/** How closely a catalogue name matches the typed text: 0 exact, 1 starts
 *  with it, 2 contains it (or every typed word), 3 only some words match. */
export function catalogMatchTier(name: unknown, q: string): number {
  const nq = normalizeSearch(q);
  const sn = normalizeSearch(String(name ?? ""));
  if (!sn || !nq) return 3;
  if (sn === nq) return 0;
  if (sn.startsWith(nq)) return 1;
  if (sn.includes(nq)) return 2;
  const words = nq.split(" ").filter(Boolean);
  const have = new Set(sn.split(" "));
  return words.length > 1 && words.every((w) => have.has(w)) ? 2 : 3;
}

async function searchLocalCatalog(q: string, priorityCode: string): Promise<any[]> {
  const { cities, hotels } = await searchHotelCatalog(q, { priorityCode, cityCap: 10, hotelCap: 8 });

  // Match: how closely the name matches what was typed (catalogMatchTier).
  const cityResults = cities.map((c) => ({
    type: "city" as const,
    CityId: c.code,
    CityName: tidyCityName(c.name),
    CountryCode: c.countryCode,
    CountryName: tidyCityName(c.countryName),
    Match: catalogMatchTier(c.name, q),
  }));

  const hotelResults = hotels.map((h) => ({
    type: "hotel" as const,
    HotelCode: h.hotelCode,
    HotelName: h.hotelName,
    CityName: tidyCityName(h.cityName),
    CityCode: h.cityCode,
    CountryCode: h.countryCode || "IN",
    CountryName: tidyCityName(h.countryName),
    Match: catalogMatchTier(h.hotelName, q),
  }));

  // "Taj MG Road": a hotel whose name matches the typed text closely goes
  // above city rows that share only a word with it ("…Road" towns). Cities
  // that match the text stay first; the rest keep their order.
  const related = (r: { Match: number }) => r.Match <= 2;
  return [
    ...cityResults.filter(related),
    ...hotelResults.filter(related),
    ...cityResults.filter((r) => !related(r)),
    ...hotelResults.filter((r) => !related(r)),
  ];
}

/** Case-insensitive "name contains q". TBO's city, country and hotel-code
 *  lists can carry an entry with no name: that entry just doesn't match. */
export const nameHas = (name: unknown, q: string): boolean =>
  typeof name === "string" && name.toLowerCase().includes(q);

/** The live TBO fallback may take this long in total (env
 *  HOTEL_CITY_LIVE_FALLBACK_MS); past it the reply is an empty list while the
 *  lookup finishes in the background and warms TBO's city-list cache. */
const liveFallbackCapMs = () => {
  const n = Number(process.env.HOTEL_CITY_LIVE_FALLBACK_MS);
  return Number.isFinite(n) && n > 0 ? n : 3000;
};

/** Queries that found nothing anywhere: answered [] at once for 10 minutes. */
const CITY_MISS_TTL_MS = 10 * 60 * 1000;
const cityMisses = new Map<string, number>();
const missKeyOf = (q: string, priorityCode: string) => `${priorityCode}|${q}`;
function isKnownMiss(key: string): boolean {
  const at = cityMisses.get(key);
  if (at === undefined) return false;
  if (Date.now() - at < CITY_MISS_TTL_MS) return true;
  cityMisses.delete(key);
  return false;
}
function rememberMiss(key: string): void {
  if (cityMisses.size >= 5000) cityMisses.clear();
  cityMisses.set(key, Date.now());
}
/** For tests. */
export function clearCityMissCache(): void {
  cityMisses.clear();
}

/** The live TBO path (TBO's city lists + the in-memory hotel-name index), used
 *  only when the catalogue and the typo match both found nothing. */
async function liveCityFallback(q: string, priorityCode: string): Promise<any[]> {
  // ── FALLBACK (Phase 3 will delete): live TBO calls + in-memory sweep ────────
  // City search (TBO) — failures must not block hotel name results.
  type CityResult = { type: "city"; CityId: string; CityName: string; CountryCode: string; CountryName: string };
  let cityResults: CityResult[] = [];
  try {
    // Search the priority country's cities first (uses 24h in-memory cache)
    const cities = await fetchCityList(priorityCode);
    let matches = cities.filter((c) => nameHas(c.CityName, q));

    if (!matches.length && q.length > 2) {
      const allCountries = await getCachedCountryList();

      // (1) Country-name match: if q names a country, return that country's
      // cities directly — no all-countries sweep. e.g. "turkey" → TR cities.
      // Deterministic pick: exact name, then startsWith, then first includes.
      const byName = allCountries.filter((c) => nameHas(c.Name, q));
      const countryMatch =
        byName.find((c) => c.Name.toLowerCase() === q) ||
        byName.find((c) => c.Name.toLowerCase().startsWith(q)) ||
        byName[0];

      if (countryMatch) {
        matches =
          String(countryMatch.Code || "").toUpperCase() === priorityCode
            ? cities
            : await fetchCityList(countryMatch.Code);
      } else {
        // (3) Bounded fallback sweep: priority countries only (drop the
        // "then all the rest" tier that caused the ~50s cold-cache tail).
        const prioritised = allCountries.filter(
          (c) => typeof c?.Code === "string" && c.Code.toUpperCase() !== priorityCode && PRIORITY_COUNTRY_CODES.has(c.Code),
        );
        for (const country of prioritised) {
          const intlCities = await fetchCityList(country.Code);
          matches.push(...intlCities.filter((c) => nameHas(c.CityName, q)));
          if (matches.length >= 10) break;
        }
      }
    }

    cityResults = matches.slice(0, 10).map(c => ({ type: "city" as const, ...c, CityName: tidyCityName(c.CityName) }));
  } catch (cityErr) {
    console.error(
      "[HOTEL-SEARCH] City search failed, returning hotel-only results:",
      cityErr instanceof Error ? cityErr.message : String(cityErr)
    );
  }

  // ── Hotel name search — always runs, uses local in-memory index ──────────────
  const hotelMatches = q.length >= 3
    ? hotelNameIndex
        .filter(h => nameHas(h?.HotelName, q))
        .slice(0, 8)
        .map(h => ({
          type: "hotel" as const,
          HotelCode: h.HotelCode,
          HotelName: h.HotelName,
          CityName: tidyCityName(h.CityName),
          CityCode: h.CityCode,
          CountryCode: h.CountryCode || "IN",
        }))
    : [];

  return [...cityResults, ...hotelMatches];
}

/** An area option in the /cities answer (Stage 3). */
function areaRow(a: AreaSuggestion) {
  return {
    type: "area" as const,
    AreaName: a.name,
    CityCode: a.cityCode,
    CityName: tidyCityName(a.cityName),
    CountryCode: a.countryCode,
    Latitude: a.lat,
    Longitude: a.lng,
    RadiusKm: a.radiusKm,
    HotelCount: a.hotelCount,
    Source: a.source,
  };
}

/** Area rows right after the leading city rows that match what was typed
 *  (Match 0–2, or no Match: typo / live rows), before every hotel row; the city
 *  and hotel rows themselves are unchanged. */
export function withAreasAfterCities<T extends { type?: string; Match?: number }>(base: T[], areas: T[]): T[] {
  let n = 0;
  while (n < base.length && base[n]?.type === "city" && (base[n]?.Match ?? 0) <= 2) n++;
  return [...base.slice(0, n), ...areas, ...base.slice(n)];
}

/** The Stage 1 typeahead (catalogue → typo match → capped live TBO). */
async function stage1CityResults(q: string, priorityCode: string): Promise<any[]> {
  const missKey = missKeyOf(q, priorityCode);
  if (isKnownMiss(missKey)) return [];

  const cityRow = (c: FuzzyCity) => ({
    type: "city" as const,
    CityId: c.code,
    CityName: tidyCityName(c.name),
    CountryCode: c.countryCode,
    CountryName: tidyCityName(c.countryName),
  });

  // 1. Local Mongo catalogue (tbocities + tbohotelmasters).
  try {
    const dbResults = await searchLocalCatalog(q, priorityCode);
    if (dbResults.length > 0) {
      // Hotels only (e.g. "banglore" matches hotels spelt that way): a city
      // one typo away goes first, so the city can still be picked.
      const words = q.split(/\s+/).filter(Boolean).length;
      if (q.length >= 5 && words <= 2 && !dbResults.some((r) => r.type === "city")) {
        const near = await fuzzyCities(q, priorityCode, 3, { strict: true }).catch(() => [] as FuzzyCity[]);
        if (near.length) return [...near.map(cityRow), ...dbResults];
      }
      return dbResults;
    }
  } catch (dbErr) {
    sbtLogger.info("[HOTEL-SEARCH] Local catalog query failed", {
      q,
      error: dbErr instanceof Error ? dbErr.message : String(dbErr),
    });
  }

  // 2. A typo or an old city name ("delhiu", "banglore", "bombay").
  try {
    const fuzzy = await fuzzyCities(q, priorityCode, 5);
    if (fuzzy.length) {
      return fuzzy.map(cityRow);
    }
  } catch (fuzzyErr) {
    sbtLogger.info("[HOTEL-SEARCH] Typo match failed", {
      q,
      error: fuzzyErr instanceof Error ? fuzzyErr.message : String(fuzzyErr),
    });
  }

  // 3. Live TBO, capped. An empty answer that completed is remembered; one
  // cut short is not (the lookup carries on and warms the cache).
  const t0 = Date.now();
  const live = liveCityFallback(q, priorityCode).then(
    (rows) => {
      if (!rows.length) rememberMiss(missKey);
      return rows;
    },
    (err) => {
      sbtLogger.info("[HOTEL-SEARCH] Live fallback failed", { q, error: err instanceof Error ? err.message : String(err) });
      return [] as any[];
    },
  );
  let timer: NodeJS.Timeout | undefined;
  const capped = await Promise.race([
    live,
    new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), liveFallbackCapMs()); }),
  ]);
  clearTimeout(timer);
  if (capped === null) {
    sbtLogger.info("[HOTEL-SEARCH] Live fallback cut short", { q, ms: Date.now() - t0 });
    return [];
  }
  return capped;
}

router.get("/cities", async (req: any, res: any) => {
  try {
    if (process.env.TBO_ENV === "mock") {
      const q = (req.query.q as string || "").toLowerCase();
      const cityMatches = MOCK_CITIES.filter(c =>
        c.CityName.toLowerCase().includes(q) ||
        c.CountryName.toLowerCase().includes(q)
      ).slice(0, 10).map(c => ({ type: "city" as const, CityId: c.CityCode, ...c }));
      return res.json(cityMatches);
    }

    const q = ((req.query.q as string) || "").toLowerCase().trim();
    if (!q || q.length < 2) return res.json([]);

    // Soft-priority country hint: orders the search, never scopes/excludes.
    // Defaults to "IN" so "search India first" comes from this param, not a
    // hardcoded country.
    const priorityCode = String(req.query.countryCode || "IN").toUpperCase();
    const base = await stage1CityResults(q, priorityCode);

    // Stage 3 area search (switch SBT_HOTEL_AREA_SEARCH_ENABLED, default OFF):
    // area options are ADDED after the city / hotel rows, never in their place.
    if (!hotelAreaSearchEnabled()) return res.json(base);
    const areas = await areaSuggestions(q, {
      priorityCode,
      hasLocalResult: base.length > 0,
      demo: isDemoUser(req.user),
    });
    res.json(areas.length ? withAreasAfterCities(base, areas.map(areaRow)) : base);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "City search failed";
    sbtLogger.error("Hotel city search failed", { error: msg });
    res.status(500).json({ error: msg });
  }
});

// ─── 2. POST /search ─────────────────────────────────────────────────────────
//
// Fast first results: the reply carries what TBO priced by ~4 s (or everything,
// if sooner) with `moreComing`; the browser then calls POST /search/more with
// the SearchId until moreComing is false. Late hotels are priced, recorded for
// the session clock and shaped exactly like the first page, so every hotel
// goes through the same PreBook / Book path with the same 40-min session.

/** ms to the first reply (env SBT_HOTEL_FIRST_RESULTS_MS, default 4000). */
export function hotelFirstResultsMs(): number {
  const n = Number(process.env.SBT_HOTEL_FIRST_RESULTS_MS);
  return Number.isFinite(n) && n >= 0 ? n : 4000;
}
/** How long one /search/more waits for a batch when nothing new is in yet. */
const MORE_WAIT_MS = 2500;
/** How often /search/more re-reads Mongo while it waits. */
const MORE_POLL_MS = 400;
/**
 * A search whose late batches have not ended this long after it started is
 * treated as over (the instance pricing it went away mid-search). TBO's worst
 * case is ~20 s (one 9.5 s call + one retry); the browser stops at 25 s.
 */
const LATE_SEARCH_ABANDON_MS = 60_000;

/**
 * Late hotels of a search, written to Mongo as they are priced (any instance
 * can serve /search/more). Runs on the instance that ran the search, after the
 * first reply. Each group is recorded for the session clock BEFORE it is
 * published, so a /prebook straight after finds it. Never throws.
 */
async function publishLateHotels(args: {
  searchId: string;
  userId: string;
  pending: HotelSearchPending;
  shape: (hotels: any[]) => any[];
  searchedAt: Date;
  marginPct: number;
}): Promise<void> {
  const { searchId, userId, pending } = args;
  let seq = 0;
  try {
    while (pending.outstanding() > 0 || pending.available() > 0) {
      if (pending.available() === 0) await pending.waitForMore(60_000);
      const hotels = args.shape(await pending.takeMore());
      if (!hotels.length) continue;
      await recordSearchedHotels(hotels, args.searchedAt);
      await SBTHotelSearchLate.create({
        searchId, seq: ++seq, kind: "batch", userId,
        hotels: customerHotelResults(hotels, args.marginPct),
      });
    }
  } catch (err: unknown) {
    sbtLogger.warn("[HOTEL-SEARCH] late hotels not published", { searchId, error: err instanceof Error ? err.message : String(err) });
  } finally {
    await SBTHotelSearchLate.create({ searchId, seq: ++seq, kind: "end", userId }).catch((err: unknown) =>
      sbtLogger.warn("[HOTEL-SEARCH] late-hotels end marker not written", { searchId, error: err instanceof Error ? err.message : String(err) }),
    );
  }
}

/** Record a page of hotels for the 40-min session clock (PreBook / Book check it). */
async function recordSearchedHotels(hotels: any[], searchedAt: Date): Promise<void> {
  const searched: Array<{ bookingCode?: unknown; hotelCode?: unknown; international?: boolean | null }> = [];
  for (const h of hotels) {
    const international = typeof h?._isInternational === "boolean" ? h._isInternational : null;
    if (h?.HotelCode) searched.push({ hotelCode: String(h.HotelCode), international });
    if (Array.isArray(h?.Rooms)) {
      for (const r of h.Rooms) {
        if (r?.BookingCode) searched.push({ bookingCode: r.BookingCode, international });
      }
    }
  }
  if (searched.length) await recordHotelSearch(searchedAt, searched);
}


router.post("/search", requireSBT, requireHotelAccess, async (req: any, res: any) => {
  try {
    if (process.env.TBO_ENV === "mock") {
      const searchId = Math.random().toString(36).slice(2, 10);
      return res.json({
        success: true,
        searchId,
        hotels: MOCK_HOTEL_RESULTS,
        source: "mock",
      });
    }

    // Stage 3 area search (switch SBT_HOTEL_AREA_SEARCH_ENABLED, default OFF;
    // off = LocationSearch ignored): the stored hotels within the radius,
    // nearest first, are the codes TBO prices.
    let near: NearHotel[] | null = null;
    if (hotelAreaSearchEnabled()) {
      const { area, error } = parseAreaInput(req.body?.LocationSearch);
      if (error) return res.status(400).json({ error });
      if (area) {
        near = await hotelsNearPoint(area, AREA_SEARCH_MAX_HOTELS);
        if (!near.length) {
          return res.status(404).json({
            message: `No hotels found within ${area.radiusKm} km of ${area.name || "this place"}`,
            code: "NO_HOTELS_NEAR",
          });
        }
      }
    }

    const result = await searchHotels({
      CityCode: near ? near[0].cityCode || req.body?.CityCode : req.body?.CityCode,
      CityName: near ? undefined : req.body?.CityName,
      CheckIn: req.body?.CheckIn,
      CheckOut: req.body?.CheckOut,
      Rooms: req.body?.Rooms,
      GuestNationality: req.body?.GuestNationality || (req.user as any)?.nationality || "IN",
      CountryCode: near ? mainCountry(near, req.body?.CountryCode || "IN") : req.body?.CountryCode,
      HotelCodes: near ? near.map((h) => h.hotelCode) : req.body?.HotelCodes,
      ...(near ? { HotelMeta: near.map(nearHotelMeta) } : {}),
      Filters: req.body?.Filters,
      workspaceId: req.workspaceObjectId,
    }, { firstResultsMs: hotelFirstResultsMs() });

    if (isHotelSearchError(result)) {
      if (result.status === 400) {
        return res.status(400).json({ error: result.error });
      }
      if (result.status === 404) {
        return res.status(404).json({ message: result.message, code: result.code });
      }
      return res.status(502).json({ message: result.message, code: result.code });
    }

    // Area search: distance on each hotel ("x km away"), nearest first.
    const km = near ? new Map(near.map((h) => [h.hotelCode, h.distanceKm])) : null;
    const shape = (hotels: any[]): any[] =>
      km
        ? hotels
            .filter((h) => km.has(String(h?.HotelCode)))
            .map((h) => ({ ...h, distanceKm: km.get(String(h.HotelCode)) }))
            .sort((a, b) => a.distanceKm - b.distanceKm)
        : hotels;
    result.hotels = shape(result.hotels as any[]);

    // Register BookingCodes for 40-minute session-age validation used by
    // /prebook and /book. Concierge's read-only search path does not need
    // this — it never proceeds to prebook on its own endpoint.
    searchCache.set(result.searchId, { data: result.hotels, ts: result.searchTs });
    // Before replying, so a /prebook straight after (any instance) finds it.
    // One clock for the whole search: late hotels are recorded with this time.
    const searchedAt = new Date(result.searchTs || Date.now());
    await recordSearchedHotels(result.hotels as any[], searchedAt);

    let moreComing = !!result.pending && result.pending.outstanding() > 0;
    if (result.pending && moreComing) {
      const userId = String(req.user?.id ?? req.user?._id ?? "");
      try {
        // Before replying, so /search/more on any instance finds the search.
        await SBTHotelSearchLate.create({ searchId: result.searchId, seq: 0, kind: "start", userId });
        void publishLateHotels({
          searchId: result.searchId, userId, pending: result.pending, shape, searchedAt, marginPct: result.marginPct,
        });
      } catch (err: unknown) {
        // No place to put late hotels: the first page stands on its own.
        moreComing = false;
        sbtLogger.warn("[HOTEL-SEARCH] late hotels off for this search", { searchId: result.searchId, error: err instanceof Error ? err.message : String(err) });
      }
    }

    // Rooms from an allow-list: selling total + per-night selling rate, no net,
    // DayRates, RSP or commission (services/sbtQuote.ts customerRoom). Each
    // hotel is priced at the percent the search service resolved for it.
    res.json({
      TraceId: "",
      Hotels: customerHotelResults(result.hotels, result.marginPct),
      SearchId: result.searchId,
      CityName: tidyCityName(result.cityName),
      // The one 40-min session clock (TBO Op Rule 7), started when these
      // BookingCodes were recorded; the server's now lets the browser fix skew.
      sessionExpiresAt: new Date(searchedAt.getTime() + HOTEL_SESSION_TTL_MS).toISOString(),
      serverNow: new Date().toISOString(),
      // More hotels are being priced: ask POST /search/more with this SearchId.
      moreComing,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Hotel search failed";
    sbtLogger.error("Hotel search failed", { userId: req.user?.id, error: msg });
    res.status(500).json({ error: msg });
  }
});

// ─── 2b. POST /search/more ───────────────────────────────────────────────────
// The hotels a search priced after its first reply (Mongo, any instance), after
// the browser's Cursor (the last seq it has; 0 at first). Waits up to
// MORE_WAIT_MS when nothing new is in yet. An unknown or expired SearchId (or
// another user's) answers "nothing more" — never an error: late hotels are a
// bonus, the first page stands on its own.
router.post("/search/more", requireSBT, requireHotelAccess, async (req: any, res: any) => {
  const searchId = String(req.body?.SearchId || "");
  const cursorIn = Number(req.body?.Cursor);
  const cursor = Number.isInteger(cursorIn) && cursorIn > 0 ? cursorIn : 0;
  const done = () => res.json({ Hotels: [], SearchId: searchId, Cursor: cursor, moreComing: false });
  try {
    if (!searchId) return done();
    const userId = String(req.user?.id ?? req.user?._id ?? "");
    const deadline = Date.now() + MORE_WAIT_MS;
    for (;;) {
      // The start row (owner), what came after the cursor, and the end row
      // wherever it is (a browser already past it must still hear "done").
      const rows = await SBTHotelSearchLate.find({ searchId, $or: [{ seq: 0 }, { seq: { $gt: cursor } }, { kind: "end" }] })
        .sort({ seq: 1 })
        .lean();
      const start = rows.find((r) => r.seq === 0);
      if (!start || start.userId !== userId) return done();
      const newer = rows.filter((r) => r.seq > cursor);
      const hotels = newer.flatMap((r) => (r.kind === "batch" && Array.isArray(r.hotels) ? r.hotels : []));
      const ended =
        rows.some((r) => r.kind === "end") ||
        Date.now() - new Date(start.createdAt).getTime() > LATE_SEARCH_ABANDON_MS;
      if (hotels.length || ended || Date.now() + MORE_POLL_MS > deadline) {
        return res.json({
          Hotels: hotels,
          SearchId: searchId,
          Cursor: newer.length ? newer[newer.length - 1].seq : cursor,
          moreComing: !ended,
        });
      }
      await new Promise((r) => setTimeout(r, MORE_POLL_MS));
    }
  } catch (err: unknown) {
    sbtLogger.warn("[HOTEL-SEARCH] late hotels not returned", { searchId, error: err instanceof Error ? err.message : String(err) });
    done();
  }
});

// ─── PreBook reply checks ────────────────────────────────────────────────────
// A PreBook is only a success when TBO says so AND gives a room with a price:
// TBO can answer HTTP 200 with Status {Code: 500, "Unexpected Error"} and no
// HotelResult (dry run 2026-12-20), which used to become a 200 with a ₹0 quote.

/** Customer wording for any PreBook that did not confirm a price. */
export const PREBOOK_FAILED_MESSAGE = "We couldn't confirm this room's price right now";
/** One TBO PreBook call's time limit (TBO answers in ~1.5–3 s). */
const PREBOOK_CALL_TIMEOUT_MS = 30_000;
/** Pause before the one automatic retry. */
const PREBOOK_RETRY_DELAY_MS = (() => {
  const n = Number(process.env.SBT_PREBOOK_RETRY_DELAY_MS);
  return Number.isFinite(n) && n >= 0 ? n : 500;
})();

type PrebookCall =
  | { kind: "reply"; httpStatus: number; data: any }
  | { kind: "transport"; reason: "timeout" | "network" | "unreadable"; httpStatus?: number; message: string };

/** One TBO PreBook call; never throws. */
async function callTboPrebook(payload: Record<string, unknown>, traceId: string): Promise<PrebookCall> {
  const t0 = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), PREBOOK_CALL_TIMEOUT_MS);
  try {
    const r = await fetch(TBO_URLS.PREBOOK, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: hotelAuthHeader() },
      body: JSON.stringify(payload),
      signal: ac.signal,
    });
    const text = await r.text();
    let d: any;
    try {
      d = JSON.parse(text);
    } catch {
      logTBOCall({ method: "HotelPreBook", traceId, request: payload, response: { httpStatus: r.status, unreadable: text.slice(0, 200) }, durationMs: Date.now() - t0 });
      return { kind: "transport", reason: "unreadable", httpStatus: r.status, message: `HTTP ${r.status}, unreadable body` };
    }
    logTBOCall({ method: "HotelPreBook", traceId, request: payload, response: d, durationMs: Date.now() - t0 });
    return { kind: "reply", httpStatus: r.status, data: d };
  } catch (err: unknown) {
    const aborted = ac.signal.aborted;
    return { kind: "transport", reason: aborted ? "timeout" : "network", message: aborted ? `no answer in ${PREBOOK_CALL_TIMEOUT_MS} ms` : (err instanceof Error ? err.message : String(err)) };
  } finally {
    clearTimeout(timer);
  }
}

export type PrebookVerdict =
  | { ok: true; hotel: any; room: any }
  | { ok: false; retryable: boolean; reason: string; tboStatusCode: number | null; tboMessage: string };

/**
 * Is this PreBook a usable success? (Price changes are a success with new
 * prices — compared later — so they are never retried.)
 *   retryable: TBO 5xx (in the body or HTTP), timeout, network, unreadable body.
 *   not retryable: any other non-success status (sold out, invalid…), no
 *   hotel/room in the reply, no price.
 */
export function prebookVerdict(call: PrebookCall): PrebookVerdict {
  if (call.kind === "transport") {
    return { ok: false, retryable: true, reason: call.reason, tboStatusCode: call.httpStatus ?? null, tboMessage: call.message };
  }
  const d = call.data;
  const code = d?.Status?.Code;
  const statusCode = code === undefined || code === null || code === "" ? null : Number(code);
  const tboMessage = String(
    d?.Status?.Description || d?.Error?.ErrorMessage || d?.PreBookResult?.Error?.ErrorMessage || "",
  ).slice(0, 300);
  if (call.httpStatus >= 500) {
    return { ok: false, retryable: true, reason: "tbo_http_5xx", tboStatusCode: call.httpStatus, tboMessage };
  }
  if (statusCode !== null && statusCode !== 200) {
    return { ok: false, retryable: statusCode >= 500, reason: "tbo_status", tboStatusCode: statusCode, tboMessage };
  }
  const hotel = d?.HotelResult?.[0] || d?.PreBookResult?.HotelResult?.[0];
  const room = hotel?.Rooms?.[0];
  if (!hotel || !room) {
    return { ok: false, retryable: false, reason: "no_room_in_reply", tboStatusCode: statusCode, tboMessage };
  }
  const price = Number(room.NetAmount ?? room.TotalFare);
  if (!Number.isFinite(price) || price <= 0) {
    return { ok: false, retryable: false, reason: "no_price_in_reply", tboStatusCode: statusCode, tboMessage };
  }
  return { ok: true, hotel, room };
}

// ─── 3. POST /prebook ────────────────────────────────────────────────────────

router.post("/prebook", requireAuth, requireSBT, async (req: any, res: any) => {
  try {
    if (await maybeRouteToDemoSimulator(req, res, "hotel-prebook")) return;
    if (process.env.TBO_ENV === "mock") {
      return res.json({
        success: true,
        prebookId: "MOCK-PREBOOK-" + Date.now(),
        status: "Prebooked",
        source: "mock",
      });
    }

    const { BookingCode, searchPrice } = req.body;
    if (!BookingCode) return res.status(400).json({ error: "BookingCode required" });

    if (!(await validateBookingCodeAge(BookingCode))) {
      return res.status(410).json({
        code: "SESSION_EXPIRED_RESEARCH_REQUIRED",
        message: "Your search session has expired. Please search again to continue.",
      });
    }

    // CROSS-002: withTBOSessionRetry handles InValidSession (ResponseStatus=4/ErrorCode=6).
    // PreBook uses Basic Auth (tokenId ignored in fn body) but TBO can still return ErrorCode=6.
    // PREBOOK-011: PaymentMode="Limit" added defensively — matches spec sample (SQ-01).
    const tboPayload = { BookingCode, PaymentMode: "Limit" };
    const prebookTraceId = BookingCode.split("!TB!")[2] || "hotel-prebook";
    // One automatic retry on a TBO 5xx / timeout / network blip (the dry run's
    // "Unexpected Error" went through at once on retry). Never on a sold-out,
    // invalid or price-changed reply.
    let call: PrebookCall = { kind: "transport", reason: "network", message: "not called" };
    let verdict: PrebookVerdict | null = null;
    let attempts = 0;
    for (; attempts < 2; ) {
      attempts++;
      await withTBOSessionRetry(
        async (_tokenId) => {
          call = await callTboPrebook(tboPayload, prebookTraceId);
          return call.kind === "reply" ? call.data : null;
        },
        (r: any) => r?.Error?.ErrorCode === 6 || r?.ResponseStatus === 4,
      );
      const v = prebookVerdict(call);
      verdict = v;
      if (v.ok === true || !v.retryable || attempts >= 2) break;
      sbtLogger.warn("[PREBOOK] TBO PreBook failed — retrying once", {
        traceId: prebookTraceId, reason: v.reason, tboStatusCode: v.tboStatusCode, tboMessage: v.tboMessage,
      });
      await new Promise((r) => setTimeout(r, PREBOOK_RETRY_DELAY_MS));
    }
    const data: any = (call as PrebookCall).kind === "reply" ? (call as any).data : null;

    // CROSS-003: explicit handling for ResponseStatus 2/3/5 in PreBook flow.
    const prebookRS = data?.ResponseStatus ?? data?.PreBookResult?.ResponseStatus;
    if (prebookRS === 2) {
      const msg = data?.Error?.ErrorMessage || data?.PreBookResult?.Error?.ErrorMessage || "PreBook failed";
      sbtLogger.error("TBO PreBook ResponseStatus=2 (Failed)", { BookingCode, error: msg });
      return res.status(502).json({ code: "TBO_FAILED", error: msg, responseStatus: 2 });
    }
    if (prebookRS === 3) {
      const msg = data?.Error?.ErrorMessage || data?.PreBookResult?.Error?.ErrorMessage || "Invalid PreBook request";
      sbtLogger.error("TBO PreBook ResponseStatus=3 (InvalidRequest)", { BookingCode, error: msg });
      return res.status(400).json({ code: "TBO_INVALID_REQUEST", error: msg, responseStatus: 3 });
    }
    if (prebookRS === 5) {
      sbtLogger.error("TBO PreBook ResponseStatus=5 (InvalidCredentials)", { BookingCode });
      return res.status(502).json({ code: "TBO_INVALID_CREDENTIALS", error: "Authentication configuration error. Please contact support.", responseStatus: 5 });
    }

    if (!verdict || !verdict.ok) {
      const v = verdict as Exclude<PrebookVerdict, { ok: true }> | null;
      // TBO's status and message only — PreBook carries no guest data.
      sbtLogger.warn("[PREBOOK] TBO PreBook failed — no price confirmed", {
        traceId: prebookTraceId, reason: v?.reason ?? "no_reply", tboStatusCode: v?.tboStatusCode ?? null,
        tboMessage: v?.tboMessage ?? "", attempts, retryable: v?.retryable ?? true,
      });
      return res.status(502).json({ code: "PREBOOK_FAILED", error: PREBOOK_FAILED_MESSAGE, retryable: v?.retryable ?? true });
    }
    if (attempts > 1) sbtLogger.info("[PREBOOK] TBO PreBook succeeded on retry", { traceId: prebookTraceId });

    const prebookHotel = verdict.hotel;
    const room0 = verdict.room;

    const netAmount = room0?.NetAmount ?? room0?.TotalFare ?? 0;
    const prebookTotalFare = room0?.TotalFare ?? netAmount;
    const recommendedSellingRate = room0?.RecommendedSellingRate ?? null;
    const supplements = Array.isArray(room0?.Supplements) ? room0.Supplements : [];
    const cancelPolicies = Array.isArray(room0?.CancelPolicies) ? room0.CancelPolicies : [];
    const isRefundable =
      typeof room0?.IsRefundable === "boolean" ? room0.IsRefundable : null;

    sbtLogger.info("[PREBOOK] IsRefundable resolved", {
      room0HasIsRefundable: typeof room0?.IsRefundable === "boolean",
      isRefundableValue: room0?.IsRefundable,
      resolvedIsRefundable: isRefundable,
      bookingCode: req.body?.BookingCode,
    });

    // Markup for display; NetAmount (what TBO Book needs) stays on the server quote.
    // The workspace's percent (services/sbtMargin.ts), domestic or international
    // as search classified this room on the server — never the request's country.
    const prebookMargin = await resolveMargin(
      req.workspaceObjectId,
      "hotel",
      await bookingCodeIsInternational(String(BookingCode), prebookHotel?.HotelCode),
    );
    const prebookMarginPct = prebookMargin.pct;
    // Whole rupee, rounded UP, never below the supplier's RSP (TBO cert spec
    // lines 1415/1746/1760) rounded up — so the charge is >= the floor even
    // when the percent is negative. The customer total is the exact charge.
    // F22: the margin applies to the larger of TotalFare and NetAmount - TDS
    // (what TBO debits less the TDS we recover): the charge never starts below cost.
    const displayTotalFare = applyMarginWithFloor(
      hotelMarginBase(room0 ?? { TotalFare: prebookTotalFare }),
      prebookMarginPct,
      recommendedSellingRate,
    );

    if (!(Number.isFinite(displayTotalFare) && displayTotalFare > 0)) {
      sbtLogger.warn("[PREBOOK] TBO PreBook failed — no price confirmed", {
        traceId: prebookTraceId, reason: "selling_price_not_positive", tboStatusCode: 200, tboMessage: "", attempts, retryable: false,
      });
      return res.status(502).json({ code: "PREBOOK_FAILED", error: PREBOOK_FAILED_MESSAGE, retryable: false });
    }

    // Price change: the browser sends the SELLING total it showed (search
    // _displayTotalFare); compare it with the same selling computation now.
    const PRICE_CHANGE_TOLERANCE = 1; // rupees — below this is rounding noise
    const prebookSelling = displayTotalFare;
    const priceChanged = typeof searchPrice === "number" && searchPrice > 0
      ? Math.abs(prebookSelling - searchPrice) > PRICE_CHANGE_TOLERANCE
      : false;
    const priceDiff = priceChanged ? Math.round((prebookSelling - searchPrice) * 100) / 100 : 0;

    // RC3a: Published Fare TDS extraction from PriceBreakUp node
    const priceBreakup: any[] = room0?.PriceBreakUp ?? [];
    const firstBreakup = priceBreakup[0] ?? {};
    const agentCommission: number = typeof firstBreakup.AgentCommission === "number"
      ? firstBreakup.AgentCommission : 0;
    const tds: number = agentCommission > 0
      ? Math.round(agentCommission * 0.02 * 100) / 100 : 0;
    const isPublishedFare: boolean = agentCommission > 0 && netAmount > prebookTotalFare + 0.5;

    // The quote is the ONLY place the net lives: /book, validate-before-payment and
    // bookings/save read NetAmount, the RSP floor, commission and TDS from it.
    const prebookQuoteId = randomUUID();
    const prebookSearchedAt = await searchedAtOf("HOTEL", BookingCode);
    try {
      await SBTQuote.create({
        quoteId: prebookQuoteId,
        product: "HOTEL",
        serverDisplayFare: displayTotalFare,
        serverNetFare: netAmount,
        sourceRef: BookingCode,
        workspaceId: callerScope(req).workspaceId,
        userId: callerScope(req).userId,
        // When this BookingCode's search ran: checkout refuses past 40 min.
        ...(prebookSearchedAt ? { searchedAt: prebookSearchedAt } : {}),
        netAmount,
        ...(typeof recommendedSellingRate === "number" ? { recommendedSellingRate } : {}),
        agentCommission,
        tds,
        isPublishedFare,
        cancelPolicies,
        // TBO's own word on refundability (null = not stated); /book stamps it on the booking.
        isRefundable,
        // Which margin priced it; the amount is selling − the room total it was applied to.
        ...marginRecord(prebookMargin, displayTotalFare - Number(prebookTotalFare || 0)),
      });
    } catch (qErr: any) {
      sbtLogger.error("[sbt-quote] hotel quote not stored — PreBook refused", {
        sourceRef: BookingCode,
        err: qErr?.message,
      });
      return res.status(503).json({ error: "Could not confirm this room's price. Please try again.", code: "QUOTE_UNAVAILABLE" });
    }

    // Customer copy: rooms from the allow-list (room 0 carries the charge), no
    // NetAmount / TotalFare / DayRates / RSP / commission / TDS anywhere.
    res.json({
      ...customerHotelResults(data, prebookMarginPct, displayTotalFare),
      priceChanged,
      priceDiff,
      supplements,
      cancelPolicies: policiesWithoutAmounts(cancelPolicies, netAmount),
      isRefundable,
      displayTotalFare,
      quoteId: prebookQuoteId,
      // The one session clock: checkout refuses this quote at searchedAt + 40 min
      // (hotelQuoteExpired). Sent as an absolute time with the server's "now" so
      // the browser corrects its own clock skew; no other room timer exists.
      ...(prebookSearchedAt ? { sessionExpiresAt: new Date(prebookSearchedAt.getTime() + HOTEL_SESSION_TTL_MS).toISOString() } : {}),
      serverNow: new Date().toISOString(),
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "PreBook failed";
    sbtLogger.error("Hotel prebook failed", { error: msg });
    res.status(500).json({ error: msg });
  }
});

// ─── GAP-40: Pre-payment validation gate ─────────────────────────────────────
// Called by frontend BEFORE Razorpay create-order. Returns {valid:true} or
// {valid:false, errors:[...]} so the UI can block Pay Now and show all issues.

router.post("/validate-before-payment", requireSBT, requireHotelAccess, ...sbtBookerGuards, async (req: any, res: any) => {
  try {
    // UNREGISTERED (B2C) company: GST details are neither validated nor sent.
    await stripSbtGstIfUnregistered(req);
    const {
      BookingCode,
      HotelRoomsDetails: hotelRoomsDetails,
      GuestNationality: _guestNat,
      isRefundable,
      isVoucherBooking,
      DepartureTransport: departureTransport,
      ArrivalTransport: arrivalTransport,
      IsPackageFare: isPackageFare,
      ValidationFlags: validationFlags = {},
      destinationCountryCode,
      isCorporateBooking,
      corporatePAN,
    } = req.body;

    // Session check — same guard as /book (validateBookingCodeAge reads Mongo)
    if (BookingCode && !(await validateBookingCodeAge(BookingCode))) {
      return res.status(400).json({
        valid: false,
        errors: [{ field: "session", code: "SESSION_EXPIRED", message: "Your search session has expired. Please search again to continue." }],
      });
    }

    // GuestNationality must equal Search-time value — never derive from per-guest field (TBO cert rule).
    const guestNationality: string = _guestNat || "IN";

    // PAN gating now keyed off hotel destination + user's Corporate toggle (TBO conf 2026-05-05).
    const _destCountry = String(destinationCountryCode || "IN").toUpperCase();
    const _isInternational = _destCountry !== "IN";
    const _isCorporateBooking = _isInternational && isCorporateBooking === true;
    const _corporatePAN = String(corporatePAN || "").trim().toUpperCase();

    const errors = validateBookingCriteria({
      hotelRoomsDetails: (hotelRoomsDetails as any[]) ?? [],
      validationFlags: validationFlags ?? {},
      guestNationality,
      isRefundable: isRefundable !== false,
      isVoucherBooking: isVoucherBooking !== false,
      departureTransport,
      arrivalTransport,
      isPackageFare: isPackageFare === true,
      isCorporateBooking: _isCorporateBooking,
      corporatePAN: _corporatePAN,
      destinationCountryCode: _destCountry,
      gstInfo: req.body?.gstInfo,
    });

    if (errors.length > 0) {
      return res.status(400).json({ valid: false, errors });
    }

    // RSP floor enforcement (TBO cert spec lines 1415/1746/1760), from the
    // server's PreBook quote: its RSP and the price the server will charge.
    // Browser values are ignored, and the floor never appears in a response.
    const vbpQuote = BookingCode ? await latestHotelQuoteFor(callerScope(req), String(BookingCode)) : null;
    const rspFloor: number | null =
      typeof (vbpQuote as any)?.recommendedSellingRate === "number" ? (vbpQuote as any).recommendedSellingRate : null;
    const customerChargedAmount = Math.round(Number((vbpQuote as any)?.serverDisplayFare) || 0);
    if (rspFloor != null && customerChargedAmount > 0) {
      if (violatesRspFloor(customerChargedAmount, rspFloor)) {
        return res.status(400).json({
          valid: false,
          success: false,
          code: "RSP_FLOOR_VIOLATED",
          message:
            "Selling price is below the supplier's recommended minimum. " +
            "Please refresh the search and try again.",
        });
      }
    }

    return res.status(200).json({ valid: true });
  } catch (err: any) {
    console.error("[validate-before-payment]", err);
    return res.status(500).json({ error: "Validation check failed. Please try again." });
  }
});

// ─── 4. POST /payment/create-order ───────────────────────────────────────────

// Razorpay order for the SERVER amount: the PreBook quote's displayTotalFare
// (body: quoteId), or a held booking's server price (body: heldBookingId).
// Any client amount is ignored. See services/sbtPaymentGate.ts.
router.post("/payment/create-order", requireAuth, requireSBT, requireHotelAccess, ...sbtBookerGuards, requireSBTStaffDirect, createOrderHandler("HOTEL"));

// ─── 5. POST /payment/verify ─────────────────────────────────────────────────

// Signature + the payment fetched from Razorpay must be captured, on this
// order, for exactly the server amount.
router.post("/payment/verify", requireAuth, requireSBT, requireHotelAccess, ...sbtBookerGuards, requireSBTStaffDirect, verifyHandler("HOTEL"));

// ─── Checkout (server-side fulfilment) ────────────────────────────────────────
// Voucher bookings and vouchering a hold: the server prices, the customer pays,
// the SERVER books with TBO and saves (browser, webhook or retry — once).
// Holds themselves commit no money and still go straight to /book.
const hotelCheckoutGuards = [requireAuth, requireSBT, requireHotelAccess, ...sbtBookerGuards];
router.post("/checkout", ...hotelCheckoutGuards, createCheckoutHandler("HOTEL"));
router.post("/checkout/:id/pay", ...hotelCheckoutGuards, payCheckoutHandler("HOTEL"));
router.post("/checkout/:id/fulfil", ...hotelCheckoutGuards, retryCheckoutHandler("HOTEL"));
router.get("/checkout/:id", ...hotelCheckoutGuards, getCheckoutHandler("HOTEL"));

// ─── 6. POST /book ───────────────────────────────────────────────────────────

router.post("/book", requireSBT, requireHotelAccess, ...sbtBookerGuards, paymentGate("hotel-book"), async (req: any, res: any) => {
  let clientRef = "";
  // Set the moment a TBO Book request may have left: from then on an unknown
  // result is UNCERTAIN (never FAILED → refund) until TBO's record settles it.
  let bookAttempted = false;
  /** Book's outcome is unknown: flag the booking for its TBO check and tell
   *  the caller (sbtFulfil classifies 202 BOOKING_UNCERTAIN → NEEDS_OPS). */
  const uncertainReply = async (reason: string, extra: { bookingId?: number } = {}) => {
    await markHotelBookUncertain(clientRef, reason, extra);
    return res.status(202).json({
      ok: false,
      status: "BOOKING_UNCERTAIN",
      clientReferenceId: clientRef,
      ...(extra.bookingId ? { BookingId: extra.bookingId } : {}),
      error: "Booking status is uncertain — our team is checking it with the hotel supplier.",
      message: `Booking status unknown. Please contact Plumtrips support with reference: ${clientRef}`,
    });
  };
  try {
    if (await maybeRouteToDemoSimulator(req, res, "hotel-book")) return;
    // TEST booking (services/houseSbt.ts): a test checkout's payment row, or a
    // hold (no money, no payment row) that is a HOUSE self-booking. Decided on
    // the server; simulated below at the TBO call, after every check has run.
    const isTestBook = req.user?.isDemoUser !== true && (
      (req as any).sbtPayment?.isTest === true ||
      (!(req as any).sbtPayment && (req.body?.bookingMode || "voucher") === "hold" &&
        await isHouseTestCheckout(req, { requestId: req.body?.sbtRequestId }))
    );
    // UNREGISTERED (B2C) company: no GST details go to TBO.
    await stripSbtGstIfUnregistered(req);
    const {
      BookingCode,
      GuestNationality: _reqNationality,
      Guests,
      PaymentId,
      bookingMode = "voucher",
    } = req.body;

    // NetAmount and the RSP floor come from the server's PreBook quote (set below),
    // never from the browser.
    let NetAmount = 0;
    let bookingRecommendedSellingRate: number | null = null;

    // GuestNationality must equal Search-time value — never derive from per-guest field (TBO cert rule).
    const GuestNationality: string = _reqNationality || "IN";
    const _allGuests: any[] =
      (req.body.HotelRoomsDetails as any[] | undefined)?.flatMap((r: any) => r.Guests || []) ??
      (Guests as any[] | undefined) ??
      [];
    const _natMismatches = _allGuests.filter((g: any) => g?.Nationality && g.Nationality !== GuestNationality);
    if (_natMismatches.length > 0) {
      console.warn(`[NATIONALITY-LOCK] ${_natMismatches.length} guest(s) had mismatched nationality — overriding all to ${GuestNationality}`);
    }

    if (!BookingCode) return res.status(400).json({ error: "BookingCode required" });

    // Backstop: checkout already checked the quote's search time before money.
    if (!(await validateBookingCodeAge(BookingCode))) {
      return res.status(410).json({
        code: "SESSION_EXPIRED_RESEARCH_REQUIRED",
        message: "Your search session has expired. Please search again to continue.",
      });
    }

    // The caller's own PreBook quote for this room: the checkout's (payment row),
    // else the latest for this BookingCode. It holds NetAmount — what TBO Book
    // needs — and the RSP floor. No quote → no booking (never a browser value).
    const scopeForQuote = callerScope(req);
    let bookQuote: any = null;
    const rowQuoteId = Array.isArray((req as any).sbtPayment?.quoteIds) ? (req as any).sbtPayment.quoteIds[0] : undefined;
    if (rowQuoteId) {
      const q: any = await loadScopedQuote(scopeForQuote, rowQuoteId, "HOTEL");
      if (q && String(q.sourceRef) === String(BookingCode)) bookQuote = q;
    } else {
      bookQuote = await latestHotelQuoteFor(scopeForQuote, String(BookingCode));
    }
    if (!bookQuote || !(Number(bookQuote.netAmount) > 0)) {
      sbtLogger.warn("[BOOK] no server PreBook quote with a net amount — refused", { hasQuote: !!bookQuote });
      return res.status(410).json({ code: "FARE_EXPIRED", error: "Fare expired, please search again" });
    }
    NetAmount = Number(bookQuote.netAmount);
    bookingRecommendedSellingRate =
      typeof bookQuote.recommendedSellingRate === "number" ? bookQuote.recommendedSellingRate : null;
    // What the customer pays: the payment row's amount, else (a hold) the quote's price.
    const serverChargedAmount =
      Number((req as any).sbtPayment?.amount) || Math.round(Number(bookQuote.serverDisplayFare) || 0);

    // GAP-36a: block hold for non-refundable rates (spec FAQ: "non refundable bookings can not be put on hold")
    // Refundability tri-state from frontend: true | false | null (unknown).
    // Spec FAQ 2912: only confirmed non-refundable cannot be held. Unknown is allowed —
    // TBO will reject the Book call if the rate truly is non-refundable, and we'll surface that error.
    const isRefundableRaw = req.body.isRefundable;
    const isRefundableConfirmedFalse = isRefundableRaw === false;

    sbtLogger.info("[BOOK] Refundability check", {
      bookingMode,
      isRefundableRaw,
      isRefundableConfirmedFalse,
      clientReferenceId: clientRef,
    });

    if (bookingMode === "hold" && isRefundableConfirmedFalse) {
      sbtLogger.warn("[BOOK] Hold rejected — rate is confirmed non-refundable", {
        clientReferenceId: clientRef,
      });
      return res.status(400).json({
        code: "NON_REFUNDABLE_HOLD_FORBIDDEN",
        error: "This rate cannot be held. Please complete payment to confirm booking.",
      });
    }

    const isRefundable: boolean = !isRefundableConfirmedFalse;

    // Tracks whether TBO triggered a price change on the Book response (persisted for finance reporting)
    let priceChangedDuringBook = false;
    let priceChangeAmount = 0;
    let bookedNetAmount = 0; // set once the quote is loaded; a lower re-quote at Book replaces it

    if (typeof GuestNationality !== "string" || GuestNationality.length !== 2) {
      return res.status(400).json({ error: "Valid guest nationality is required." });
    }

    const hotelRoomsDetailsRaw: any[] | undefined = req.body.HotelRoomsDetails;

    // Transport + package fare fields — declared early for both validation and TBO payload
    const departureTransport = req.body.DepartureTransport as
      | { DepartureTransportType?: number; TransportInfoId?: string; Time?: string }
      | undefined;
    const isPackageFare: boolean = req.body.IsPackageFare === true;
    const arrivalTransport = req.body.ArrivalTransport as
      | { ArrivalTransportType?: number; TransportInfoId?: string; Time?: string }
      | undefined;

    // Read PreBook validation flags; retained for buildRoomPassengers field-inclusion logic.
    const validationFlags = req.body?.ValidationFlags ?? {};

    // PAN is now driven by HOTEL DESTINATION COUNTRY, not by per-property TBO flags.
    // TBO support confirmation (2026-05-05): domestic India hotels never require PAN;
    // international hotels always require lead PAN regardless of property's PanMandatory flag.
    // Spec note: a silent fallback to "IN" was found to risk skipping PAN propagation on
    // international hotels when upstream sources are missing the field. Now we require an
    // explicit ISO code.
    const rawDestCountry = String(
      req.body?.destinationCountryCode ||
      req.body?.countryCode ||
      ""
    ).trim().toUpperCase();

    if (!rawDestCountry || !/^[A-Z]{2}$/.test(rawDestCountry)) {
      sbtLogger.error("[BOOK] destinationCountryCode missing or invalid in request", {
        bookingPayloadKeys: Object.keys(req.body || {}),
        destinationCountryCode: req.body?.destinationCountryCode,
        countryCode: req.body?.countryCode,
        clientReferenceId: clientRef,
      });
      return res.status(400).json({
        code: "DESTINATION_COUNTRY_REQUIRED",
        error: "destinationCountryCode is required and must be a 2-letter ISO country code (e.g., 'IN', 'AE'). The booking cannot proceed without it.",
      });
    }

    const destinationCountryCode = rawDestCountry;
    const isDomesticHotel = destinationCountryCode === "IN";
    const isInternationalHotel = !isDomesticHotel;

    sbtLogger.info("[BOOK] Destination resolved", {
      destinationCountryCode,
      isDomesticHotel,
      isInternationalHotel,
      clientReferenceId: clientRef,
    });

    // CORPORATE_NOT_ALLOWED_ON_RATE — restored 2026-05-13 PM after
    // TBO clarification confirmed CorporateBookingAllowed is enforced
    // server-side. The frontend at SBTHotelGuests.tsx surfaces this
    // constraint to the user before Book is called; this backend gate
    // is defense-in-depth in case of FE bypass.
    //
    // Corporate is gated PER RATE by TBO's ValidationInfo.CorporateBookingAllowed
    // (spec §2774). Spec table uses the typo "CorporateBokingAllowed"; live PreBook
    // responses use the correct spelling. Honor both.
    const corporateBookingAllowed =
      validationFlags?.CorporateBookingAllowed === true ||
      validationFlags?.CorporateBokingAllowed === true;

    // Defensive gate: if the client requested Corporate but the rate disallows it,
    // reject before the TBO call rather than waste a Book attempt.
    if (req.body?.isCorporateBooking === true && !corporateBookingAllowed) {
      return res.status(400).json({
        code: "CORPORATE_NOT_ALLOWED_ON_RATE",
        error: "Corporate booking is not allowed for this hotel. Please continue with normal booking.",
      });
    }

    // Corporate booking flag + PAN come from the user (Corporate toggle on payment page),
    // NOT from CustomerWorkspace lookup. Only honored for international bookings on rates
    // where TBO's ValidationInfo.CorporateBookingAllowed is true.
    const isCorporateBooking =
      isInternationalHotel && req.body?.isCorporateBooking === true && corporateBookingAllowed;
    const corporatePAN = String(req.body?.corporatePAN || "").trim().toUpperCase();

    // Flags retained for buildRoomPassengers TBO field-inclusion logic (passport, GST).
    const panMandatory = validationFlags.PanMandatory === true;
    // Honor both TBO spellings: spec table uses "PassportMandatory"; FAQ uses "IsPassportRequired".
    const passportMandatory =
      validationFlags.PassportMandatory === true ||
      validationFlags.IsPassportRequired === true;

    // Resolve lead-adult PAN from request — copied to every passenger when international.
    const _allRoomGuests: any[] = (hotelRoomsDetailsRaw ?? []).flatMap(
      (r: any) => r?.Guests ?? r?.HotelPassenger ?? []
    );
    const _leadAdult = _allRoomGuests.find(
      (g: any) => Number(g?.PaxType) === 1 && g?.LeadPassenger
    ) ?? _allRoomGuests.find((g: any) => Number(g?.PaxType) === 1);
    const leadAdultPAN = String(_leadAdult?.PAN || "").trim().toUpperCase();

    sbtLogger.info("[BOOK] Lead adult PAN resolved", {
      hasLeadAdult: !!_leadAdult,
      leadAdultRoleType: _leadAdult?.PaxType,
      leadPanProvided: !!leadAdultPAN,
      panMasked: leadAdultPAN ? leadAdultPAN.slice(0, 5) + "XXXXX" : null,
      clientReferenceId: clientRef,
    });

    // GAP-40: Shared validation gate — collect-all errors, same logic as /validate-before-payment.
    // Defense-in-depth: /book validates independently even when frontend calls /validate-before-payment first.
    const _valErrors = validateBookingCriteria({
      hotelRoomsDetails: hotelRoomsDetailsRaw ?? [],
      validationFlags,
      guestNationality: GuestNationality,
      isRefundable,
      isVoucherBooking: bookingMode !== "hold",
      departureTransport,
      arrivalTransport,
      isPackageFare,
      isCorporateBooking,
      corporatePAN,
      destinationCountryCode,
      gstInfo: req.body?.gstInfo,
    });
    if (_valErrors.length > 0) {
      return res.status(400).json({ error: _valErrors[0].message, errors: _valErrors, valid: false });
    }

    // Per-room passenger builder — Title/FirstName/LastName/MiddleName flow VERBATIM from
    // the request payload (TBO cert items 24, 26, 7; verification report 2026-05-12).
    // The /book route's validateBookingCriteria gate runs before this builder and rejects
    // empty/placeholder values; therefore no normalize/trim/substring/default is applied here.
    // PAN handling per TBO confirmation (2026-05-05):
    //   Domestic India hotel  → omit PAN entirely on every passenger.
    //   International hotel   → copy lead-adult's PAN onto every passenger (adults + children).
    //                           Corporate bookings additionally attach CorporatePAN to lead adult.
    const buildRoomPassengers = (room: any, roomIndex: number, primaryContact: { phone: string; email: string }): Record<string, unknown>[] => {
      const roomGuests: any[] = room.Guests ?? room.HotelPassenger ?? [];
      const leadAdult = roomGuests.find((g: any) => Number(g.PaxType) === 1 && g.LeadPassenger)
        ?? roomGuests.find((g: any) => Number(g.PaxType) === 1);

      return roomGuests.map((g: any) => {
        if (Number(g.PaxType) === 2) {
          // Child passenger — Title/FirstName/LastName supplied by the user and forwarded verbatim.
          // No Phoneno/Email/PassportNo keys — fields must be absent, not null (Rule 5 forbidden list).
          const childPax: Record<string, unknown> = {
            Title: g.Title,
            FirstName: g.FirstName,
            LastName: g.LastName,
            MiddleName: g.MiddleName ?? "",
            PaxType: 2,
            LeadPassenger: false,
            Age: Number(g.Age),
          };
          // International: TBO requires lead's PAN to be carried on children too.
          // TBO confirmation 2026-05-05: international hotels propagate lead PAN onto every
          // passenger including children. Log the decision for cert log audits.
          if (isInternationalHotel && leadAdultPAN) {
            childPax.PAN = leadAdultPAN;
            sbtLogger.info("[BOOK] Child PAN propagated from lead adult", {
              destinationCountryCode,
              childFirstName: childPax.FirstName,
              panMasked: leadAdultPAN.slice(0, 5) + "XXXXX",
              clientReferenceId: clientRef,
            });
          } else if (isInternationalHotel && !leadAdultPAN) {
            sbtLogger.warn("[BOOK] International hotel but lead PAN is empty — child has no PAN", {
              destinationCountryCode,
              childFirstName: childPax.FirstName,
              clientReferenceId: clientRef,
            });
          }
          return childPax;
        }

        // Adult passenger — Title/FirstName/LastName/MiddleName forwarded verbatim.
        // Phoneno/Email omitted entirely when empty (TBO rejects empty-string contact fields).
        const isRoomLead = g === leadAdult;
        const base: Record<string, unknown> = {
          Title: g.Title,
          FirstName: g.FirstName,
          LastName: g.LastName,
          MiddleName: g.MiddleName ?? "",
          Nationality: GuestNationality,
          PaxType: 1,
          LeadPassenger: isRoomLead,
          Age: 0,
        };
        const phoneToUse = String(g.Phone || g.Phoneno || "").trim() || (isRoomLead ? primaryContact.phone : "");
        const emailToUse = String(g.Email || "").trim() || (isRoomLead ? primaryContact.email : "");
        if (phoneToUse) base.Phoneno = phoneToUse;
        if (emailToUse) base.Email = emailToUse;

        if (passportMandatory) {
          base.PassportNo = g.PassportNo || "";
          base.PassportIssueDate = g.PassportIssueDate || "0001-01-01T00:00:00";
          base.PassportExpDate = g.PassportExpDate || "0001-01-01T00:00:00";
        }

        // International: every adult carries the lead's PAN (lead supplies, others get a copy).
        if (isInternationalHotel && leadAdultPAN) {
          base.PAN = leadAdultPAN;
          sbtLogger.info("[BOOK] Adult PAN propagated from lead adult", {
            destinationCountryCode,
            adultFirstName: base.FirstName,
            isLead: g.LeadPassenger === true,
            panMasked: leadAdultPAN.slice(0, 5) + "XXXXX",
            clientReferenceId: clientRef,
          });
        }

        // International + Corporate: attach CorporatePAN to the lead adult only.
        if (isInternationalHotel && isCorporateBooking && corporatePAN && isRoomLead) {
          base.CorporatePAN = corporatePAN;
        }

        // BOOK-013: GST fields — lead adult of first room only when GSTAllowed=true.
        if (roomIndex === 0 && !!g.LeadPassenger && validationFlags.GSTAllowed === true && req.body?.gstInfo) {
          const gst = req.body.gstInfo;
          if (gst.gstin)          base.GSTNumber                = gst.gstin;
          if (gst.companyName)    base.GSTCompanyName           = gst.companyName;
          if (gst.companyAddress) base.GSTCompanyAddress        = gst.companyAddress;
          if (gst.companyPhone)   base.GSTCompanyContactNumber  = gst.companyPhone;
          if (gst.companyEmail)   base.GSTCompanyEmail          = gst.companyEmail;
        }

        return base;
      });
    };

    const primaryContactForPayload = getPrimaryLeadContact(
      req.body.HotelRoomsDetails ?? (Guests ? [{ Guests }] : [])
    );
    const HotelRoomsDetails = req.body.HotelRoomsDetails
      ? (req.body.HotelRoomsDetails as any[]).map((room: any, roomIdx: number) => ({
          HotelPassenger: buildRoomPassengers(room, roomIdx, primaryContactForPayload),
        }))
      : [{ HotelPassenger: buildRoomPassengers({ Guests: Guests || [] }, 0, primaryContactForPayload) }];

    // GAP-02: implication-rule sanity check — spec says PackageDetailsMandatory:true implies IsPackageFare:true.
    // Log warning if we see PackageDetailsMandatory (signalled by ArrivalTransport present) without IsPackageFare.
    if (arrivalTransport?.TransportInfoId && !isPackageFare) {
      console.warn('[GAP-02] Spec violation: ArrivalTransport present but IsPackageFare false. Expected impossible per TBO Package Fare Validation.');
    }

    // GAP-01: UUID-based ClientReferenceId (replaces Date.now(); cert mandate).
    // Frontend owns the value — generate once per booking attempt and reuse across retries.
    // Backend falls back to a new UUID if the frontend doesn't send one.
    const _clientRefInput = typeof req.body.ClientReferenceId === "string" ? req.body.ClientReferenceId.trim() : "";
    clientRef = _clientRefInput || `PLM-${randomUUID()}`;

    // Pre-persist pattern: create a PENDING skeleton record BEFORE calling TBO.
    // The unique sparse index on clientReferenceId serializes concurrent identical requests,
    // closing the race window between TBO call and save.
    // Server price of this room (the caller's PreBook quote), stamped on the
    // booking so vouchering a hold later is charged this — never a browser figure.
    const _sellingQuote = bookQuote;
    const _bookUserId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    if (_bookUserId && req.workspaceObjectId) {
      try {
        // The company GST going to TBO with this booking (bookings/save never sets it).
        const supplierGst = supplierGstOf(HotelRoomsDetails.flatMap((r: any) => r?.HotelPassenger ?? []));
        await SBTHotelBooking.create({
          clientReferenceId: clientRef,
          status: "PENDING",
          // How TBO can be asked about this Book if its reply never arrives.
          ...(tboTraceIdOf(BookingCode) ? { bookTraceId: tboTraceIdOf(BookingCode) } : {}),
          ...(supplierGst ? { supplierGst } : {}),
          ...(isTestBook ? { isTest: true, testSimulated: true } : {}),
          ...(_sellingQuote ? { serverSellingTotal: Math.round(Number(_sellingQuote.serverDisplayFare) || 0) } : {}),
          // Our cost, from the server quote — bookings/save never takes these from the body.
          netAmount: NetAmount,
          ...(bookingRecommendedSellingRate != null ? { recommendedSellingRate: bookingRecommendedSellingRate } : {}),
          agentCommission: Number(bookQuote.agentCommission) || 0,
          tds: Number(bookQuote.tds) || 0,
          isPublishedFare: bookQuote.isPublishedFare === true,
          // The margin the PreBook quote recorded (services/sbtMargin.ts) —
          // reports and invoices read this, never selling − net.
          ...(typeof bookQuote.marginPct === "number" ? {
            marginPercent: bookQuote.marginPct,
            marginAmount: Number(bookQuote.marginAmount) || 0,
            marginSource: bookQuote.marginSource,
            marginOverrideId: bookQuote.marginOverrideId || undefined,
            marginVersion: Number(bookQuote.marginVersion) || 0,
            displayAmount: Math.round(Number(bookQuote.serverDisplayFare) || 0),
          } : {}),
          userId: _bookUserId,
          workspaceId: req.workspaceObjectId,
          bookingId: "",
          confirmationNo: "",
          hotelName: "",
          checkIn: "",
          checkOut: "",
          totalFare: 0,
          // Refund status from TBO's PreBook room (the server quote) — never the
          // browser's flag; unknown stays null (services/sbtHotelRefund.ts).
          isRefundable: tboRoomRefundable({
            IsRefundable: bookQuote.isRefundable,
            CancelPolicies: bookQuote.cancelPolicies,
          }),
          refundableFromTbo: true,
          currency: "INR",
          guests: [],
          rooms: 1,
          cancelPolicies: Array.isArray(bookQuote.cancelPolicies) ? bookQuote.cancelPolicies : [],
          paymentStatus: "pending",
          paymentId: PaymentId || "",
          razorpayOrderId: "",
          razorpayAmount: 0,
          isVouchered: false,
        });
      } catch (_ce: any) {
        if (_ce?.code === 11000) {
          // De-dupe triggered — a request with this clientReferenceId already exists.
          const _existing = await SBTHotelBooking.findOne({ clientReferenceId: clientRef }).lean();
          if (!_existing) return res.status(500).json({ error: "De-dupe lookup failed" });
          if (_existing.status === "CONFIRMED" || _existing.status === "HELD") {
            return res.json({
              ok: true,
              bookingId: String(_existing.bookingId ?? ""),
              BookingId: _existing.bookingId ?? "",
              ConfirmationNo: _existing.confirmationNo ?? "",
              BookingRefNo: _existing.bookingRefNo ?? "",
              isHeld: _existing.isHeld ?? _existing.status === "HELD",
              lastVoucherDate: _existing.lastVoucherDate ?? null,
              clientReferenceId: clientRef,
              deduplicated: true,
            });
          }
          if (_existing.status === "PENDING") {
            return res.status(202).json({
              ok: false,
              status: "BOOKING_PENDING",
              clientReferenceId: clientRef,
              message: "A booking with this reference is already in progress.",
              deduplicated: true,
            });
          }
          // FAILED — idempotent failure return. Frontend must use a new clientReferenceId to retry.
          return res.json({
            ok: false,
            status: _existing.status,
            clientReferenceId: clientRef,
            failureReason: _existing.failureReason || "Booking previously failed.",
            deduplicated: true,
          });
        }
        // Non-duplicate error: log and continue — don't block the booking.
        sbtLogger.warn("Hotel pre-persist failed (non-E11000) — continuing without de-dupe guard", {
          error: _ce?.message, clientRef,
        });
      }
    }

    bookedNetAmount = NetAmount;
    const tboPayload: Record<string, unknown> = {
      EndUserIp: process.env.TBO_EndUserIp || "1.1.1.1",
      BookingCode,
      ClientReferenceId: clientRef,
      GuestNationality,
      IsVoucherBooking: bookingMode !== "hold",
      RequestedBookingMode: 5,
      NetAmount,
      HotelRoomsDetails,
      // International + Corporate booking: surface IsCorporate + CorporatePAN at top level too,
      // matching the per-passenger CorporatePAN attached in buildRoomPassengers.
      ...(isInternationalHotel && isCorporateBooking ? { IsCorporate: true } : {}),
      ...(isInternationalHotel && isCorporateBooking && corporatePAN ? { CorporatePAN: corporatePAN } : {}),
    };
    if (isPackageFare) {
      tboPayload.IsPackageFare = true;
    }
    if (arrivalTransport?.TransportInfoId) {
      tboPayload.ArrivalTransport = {
        ArrivalTransportType: arrivalTransport.ArrivalTransportType ?? 0,
        TransportInfoId: arrivalTransport.TransportInfoId,
        Time: arrivalTransport.Time || "0001-01-01T00:00:00",
      };
    }
    if (departureTransport?.TransportInfoId) {
      tboPayload.DepartureTransport = {
        DepartureTransportType: departureTransport.DepartureTransportType ?? 0,
        TransportInfoId: departureTransport.TransportInfoId,
        Time: departureTransport.Time || "0001-01-01T00:00:00",
      };
    }

    // Helper: call GetBookingDetail to verify actual booking status.
    // Hotel REST API authenticates via Basic Auth ONLY — the certified contract
    // sends NO body TokenId (an AIR-account TokenId is rejected as ErrorCode 6).
    async function verifyBookingStatus(bookingId: number): Promise<any> {
      const detailPayload = {
        EndUserIp: process.env.TBO_EndUserIp || "1.1.1.1",
        BookingId: bookingId,
      };
      const dt0 = Date.now();
      const detailRes = await fetch(
        TBO_URLS.GET_BOOKING_DETAIL,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: hotelAuthHeader() },
          body: JSON.stringify(detailPayload),
        }
      );
      const rawData = (await detailRes.json()) as any;
      logTBOCall({
        method: "HotelGetBookingDetail",
        traceId: `hotel-book-verify-${bookingId}`,
        bookingId,
        request: detailPayload,
        response: rawData,
        durationMs: Date.now() - dt0,
      });
      return rawData?.GetBookingDetailResult || rawData?.BookResult || rawData;
    }

    // Helper: send success response and (if not hold) fire-and-forget voucher generation
    async function sendSuccessAndVoucher(result: any, data: any) {
      const isHeld = bookingMode === "hold";

      // TBO cert Item 31 — DO NOT call GetBookingDetail synchronously here.
      // TBO requires waiting ≥120s before calling it; the deferred-status-check
      // scheduled below handles paxDetails, roomDescription, lastVoucherDate, etc.
      // What we CAN do inline: read fields the Book response already gave us.
      const bookResponseTboRefNo: string | null =
        (result as any)?.TBOReferenceNo
          ? String((result as any).TBOReferenceNo)
          : null;

      const lastVoucherDate =
        result?.LastVoucherDate ??
        result?.LastCancellationDate ??
        result?.VoucherDate ??
        null;

      // Invalidate search cache and evict only this booking's code — clearing the entire map would
      // terminate every concurrent user's 40-min session window (CROSS-011).
      searchCache.clear();
      if (BookingCode) {
        await forgetHotelBookingCode(BookingCode);
      }

      // TBO textual cancellation policy from Book response (spec line 2425). Used by the
      // Confirmed page and Bookings list to show TBO's verbatim policy text. Defensively
      // checks both top-level and per-room locations.
      const _bookCancellationPolicyText: string | null =
        typeof (result as any)?.CancellationPolicy === "string"
          ? (result as any).CancellationPolicy
          : typeof (result as any)?.HotelRoomsDetails?.[0]?.CancellationPolicy === "string"
          ? (result as any).HotelRoomsDetails[0].CancellationPolicy
          : null;

      // GAP-01: Update pre-persist skeleton to CONFIRMED/HELD with TBO booking details.
      // State derivation: spec line 2030 — derive (status, isHeld, isVouchered, voucherStatus) atomically
      // from TBO's (Status, VoucherStatus) pair. Replaces the prior split writes that produced the
      // "status: 'HELD' + isHeld: false" inconsistency seen on booking 2122199.
      const derivedState = deriveStateFromBookResponse(result, {
        isVoucherBookingRequest: !isHeld,
      });
      // TBO cert Item 31 — schedule GetBookingDetail 120s after Book. The cron
      // sweep in orphan-pending-cleanup.ts also picks up this booking via the
      // pendingStatusCheckAt index, so the check survives a server restart.
      const _deferredCheckAt = new Date(Date.now() + DEFERRED_STATUS_CHECK_DELAY_MS);
      let _savedBookingDocId: string | null = null;
      try {
        const _savedDoc = await SBTHotelBooking.findOneAndUpdate(
          { clientReferenceId: clientRef },
          { $set: {
            // State flags — all four fields written together, never as a subset.
            ...derivedState,
            // TBO identifiers
            bookingId: String(result?.BookingId ?? ""),
            confirmationNo: String(result?.ConfirmationNo ?? ""),
            bookingRefNo: String(result?.BookingRefNo ?? ""),
            // TraceId — spec line 15. Persist for diagnostics and TBO support requests.
            ...(result?.TraceId ? { traceId: String(result.TraceId) } : {}),
            // PAN / corporate audit
            // panMandatory now persisted on every booking (was previously HELD-only).
            // Captures TBO's prebook flag for audit/diagnostics — actual PAN logic is destination-driven.
            panMandatory: !!panMandatory,
            // PAN audit (TBO conf 2026-05-05) — international + corporate flow.
            isCorporateBooking: !!isCorporateBooking,
            ...(isCorporateBooking && corporatePAN ? { corporatePAN } : {}),
            // Lead-adult PAN sent to TBO at HOLD. TBO never echoes PAN back via
            // GetBookingDetail, so this is the only durable source for
            // backfilling paxDetails[].pan in the deferred status check.
            ...(leadAdultPAN ? { heldLeadPAN: leadAdultPAN } : {}),
            // TBO cert Item 31 — opportunistically read TBOReferenceNo from the Book
            // response itself (no extra TBO call). TBO usually returns it only on
            // GetBookingDetail, but on rare responses it's already present here.
            // The deferred check at T+120s will populate it for the common case.
            ...(bookResponseTboRefNo ? { tboReferenceNo: bookResponseTboRefNo } : {}),
            // What we actually pay TBO (a lower price at Book replaces the quoted net)
            netAmount: bookedNetAmount,
            priceChangedDuringBook,
            priceChangeAmount,
            // The supplier's own Book response, kept server-side (the customer's copy is stripped)
            raw: data,
            // Selling rate / cancellation text
            ...(bookingRecommendedSellingRate != null ? { recommendedSellingRate: bookingRecommendedSellingRate } : {}),
            ...(_bookCancellationPolicyText ? { cancellationPolicyText: _bookCancellationPolicyText } : {}),
            // TBO cert Item 31 — schedule the deferred status check.
            pendingStatusCheckAt: _deferredCheckAt,
            statusCheckDone: false,
            statusCheckAttempts: 0,
          }},
          { new: true },
        );
        _savedBookingDocId = _savedDoc?._id ? String(_savedDoc._id) : null;
      } catch { /* non-fatal — booking succeeded; DB update is best-effort */ }

      res.json({
        ok: true,
        bookingId: String(result?.BookingId ?? ""),
        BookingId: result?.BookingId ?? "",
        ConfirmationNo: result?.ConfirmationNo ?? "",
        BookingRefNo: result?.BookingRefNo ?? "",
        invoiceNumber: result?.InvoiceNumber ?? "",
        HotelBookingStatus: result?.HotelBookingStatus ?? result?.BookingStatus ?? "",
        PaymentId,
        isHeld,
        lastVoucherDate,
        priceChangedDuringBook,
        clientReferenceId: clientRef,
        raw: stripHotelCost(data),
      });

      const tboBookingId = Number(result?.BookingId);
      if (tboBookingId && !isHeld) {
        const tboStatus = Number(result?.Status ?? -1);
        const isAutoVouchered =
          result?.IsVoucherBooking === true && result?.VoucherStatus === true;

        if (isAutoVouchered) {
          // Spec line 1979: when IsVoucherBooking=true is sent and TBO returns VoucherStatus=true,
          // the booking is already vouchered. Persist the GENERATED state and invoice number.
          // No GenerateVoucher call — that would produce ErrorCode 2 "already generated".
          SBTHotelBooking.findOneAndUpdate(
            { bookingId: String(tboBookingId) },
            { $set: { voucherStatus: "GENERATED", invoiceNumber: result?.InvoiceNumber || "" } }
          ).catch((err: any) =>
            sbtLogger.error("Failed to update voucher status after auto-voucher", { err: err?.message })
          );
        } else if (tboStatus === 1 && result?.VoucherStatus === false) {
          // Spec line 1987: IsVoucherBooking=true was sent but TBO returned VoucherStatus=false with Status=1.
          // This is the "Pending" case. Mark PENDING for the orphan-pending-cleanup cron to reconcile.
          // Do NOT call GenerateVoucher — that is the wrong recovery path per spec.
          SBTHotelBooking.findOneAndUpdate(
            { bookingId: String(tboBookingId) },
            { $set: { status: "PENDING", voucherStatus: "PENDING" } }
          ).catch((err: any) =>
            sbtLogger.error("Failed to mark booking PENDING for cron reconciliation", {
              bookingId: tboBookingId,
              err: err?.message,
            })
          );
          sbtLogger.info("Hotel Book returned PENDING — scheduled for cron reconciliation", {
            bookingId: tboBookingId,
          });
        }
        // No else: any other state (Status=0/3/6) is already handled by the failure paths upstream.
      }

      // TBO cert Item 31 — schedule GetBookingDetail to run ≥120s after this Book call.
      // The booking's pendingStatusCheckAt has already been persisted above, so if the
      // server restarts before this timer fires, the cron sweep in
      // orphan-pending-cleanup.ts will pick it up on the next minute.
      if (tboBookingId && _savedBookingDocId) {
        const _docId = _savedBookingDocId;
        setTimeout(() => {
          runDeferredStatusCheck(_docId).catch((err: any) => {
            sbtLogger.error("Deferred status check failed (in-process timer)", {
              bookingDocId: _docId,
              tboBookingId,
              err: err?.message || String(err),
            });
          });
        }, DEFERRED_STATUS_CHECK_DELAY_MS).unref?.();
      }

      sbtLogger.info("Hotel booking TBO response stored", {
        BookingId: result?.BookingId, isHeld, userId: req.user?.id,
      });
    }

    // Defense-in-depth: strip empty/placeholder-date fields. PAN handling per TBO confirmation
    // (2026-05-05): domestic = strip PAN/CorporatePAN entirely; international = preserve on all
    // passengers (children inherit lead's PAN). Children always shed contact/passport keys.
    for (const room of (tboPayload.HotelRoomsDetails as any[]) ?? []) {
      for (const g of room?.HotelPassenger ?? []) {
        if (Number(g.PaxType) === 2) {
          // Children: contact/passport must be absent; CorporatePAN never applies.
          if ("Phoneno" in g) delete g.Phoneno;
          if ("Email" in g) delete g.Email;
          if ("PassportNo" in g) delete g.PassportNo;
          if ("PassportIssueDate" in g) delete g.PassportIssueDate;
          if ("PassportExpDate" in g) delete g.PassportExpDate;
          if ("CorporatePAN" in g) delete g.CorporatePAN;
        } else {
          // Adult field cleanup
          if (g.PassportNo === "") delete g.PassportNo;
          if (g.PassportIssueDate === "0001-01-01T00:00:00") delete g.PassportIssueDate;
          if (g.PassportExpDate === "0001-01-01T00:00:00") delete g.PassportExpDate;
        }

        // PAN/CorporatePAN gating by hotel destination
        if (isDomesticHotel) {
          if ("PAN" in g) delete g.PAN;
          if ("CorporatePAN" in g) delete g.CorporatePAN;
        } else {
          if (g.PAN === "") delete g.PAN;
          if (g.CorporatePAN === "") delete g.CorporatePAN;
        }
      }
    }

    // Audit fields persisted on every FAILED write so diagnostics see what was attempted.
    const _failedAudit: Record<string, unknown> = {
      isCorporateBooking: !!isCorporateBooking,
      corporatePAN: corporatePAN || "",
      panMandatory: !!panMandatory,
      ...(bookingRecommendedSellingRate != null
        ? { recommendedSellingRate: bookingRecommendedSellingRate }
        : {}),
    };

    // RSP floor enforcement (TBO cert spec lines 1415/1746/1760) — last-resort gate.
    // Fails closed: if the customer-charged amount is below RSP, block the TBO Book call,
    // mark the pre-persist record FAILED, and surface RSP_FLOOR_VIOLATED so the frontend
    // can trigger a refund flow if Razorpay already charged.
    {
      const _chargedAmount = serverChargedAmount;
      if (
        bookingRecommendedSellingRate != null &&
        _chargedAmount > 0 &&
        violatesRspFloor(_chargedAmount, bookingRecommendedSellingRate)
      ) {
        const _detail = `Charged ${_chargedAmount} below RSP ${bookingRecommendedSellingRate}`;
        sbtLogger.error("Hotel /book blocked by RSP floor", {
          userId: req.user?.id,
          clientRef,
          BookingCode,
          rsp: bookingRecommendedSellingRate,
          chargedAmount: _chargedAmount,
        });
        try {
          await SBTHotelBooking.findOneAndUpdate(
            { clientReferenceId: clientRef },
            {
              $set: {
                ..._failedAudit,
                status: "FAILED",
                failureReason: `RSP_FLOOR_VIOLATED: ${_detail}`,
                recommendedSellingRate: bookingRecommendedSellingRate,
              },
            },
          );
        } catch { /* best effort — booking still rejected below */ }
        return res.status(400).json({
          success: false,
          code: "RSP_FLOOR_VIOLATED",
          message:
            "Booking blocked: selling price is below the supplier's " +
            "recommended minimum. Refund will be processed.",
        });
      }
    }

    if (isTestBook) {
      await simulateTestHotelBook(req, res, { clientRef, bookingMode, paymentId: PaymentId });
      return;
    }

    const t0 = Date.now();
    let data: any;
    let bookTimedOut = false;
    let _retried = false;

    try {
      const bookController = new AbortController();
      const bookTimer = setTimeout(() => bookController.abort(), 120_000);
      try {
        assertSupplierWriteAllowed("hotelBook"); // services/houseSbt.ts
        bookAttempted = true;
        const tboRes = await fetch(
          TBO_URLS.BOOK,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: hotelAuthHeader(),
            },
            body: JSON.stringify(tboPayload),
            signal: bookController.signal,
          }
        );
        data = (await tboRes.json()) as any;
      } finally {
        clearTimeout(bookTimer);
      }

      // GAP-03: InValidSession retry — mirrors tbo.flight.service.ts:167 (ResponseStatus=4 or ErrorCode=6)
      // Distinct from GAP-31: BookingCode age (410) is checked before the TBO call; this check runs after.
      const _bookResult0 = data?.BookResult || data;
      if (
        (_bookResult0?.ResponseStatus === 4 || _bookResult0?.Error?.ErrorCode === 6) &&
        !_retried
      ) {
        _retried = true;
        sbtLogger.warn("TBO Hotel Book InValidSession — clearing token and retrying", {
          userId: req.user?.id, clientRef,
          ResponseStatus: _bookResult0?.ResponseStatus,
          ErrorCode: _bookResult0?.Error?.ErrorCode,
        });
        await logoutTBO();
        await getTBOToken({ forceRefresh: true });
        const _srController = new AbortController();
        const _srTimer = setTimeout(() => _srController.abort(), 120_000);
        const _srT0 = Date.now();
        try {
          assertSupplierWriteAllowed("hotelBook"); // services/houseSbt.ts
          const _srRes = await fetch(
            TBO_URLS.BOOK,
            {
              method: "POST",
              headers: { "Content-Type": "application/json", Authorization: hotelAuthHeader() },
              body: JSON.stringify(tboPayload),
              signal: _srController.signal,
            }
          );
          data = (await _srRes.json()) as any;
          logTBOCall({
            method: "HotelBook-SessionRetry",
            traceId: `hotel-book-session-retry-${clientRef}`,
            clientReferenceId: clientRef,
            bookingId: data?.BookResult?.BookingId,
            request: tboPayload,
            response: data,
            durationMs: Date.now() - _srT0,
          });
        } finally {
          clearTimeout(_srTimer);
        }
        const _retryResult0 = data?.BookResult || data;
        if (_retryResult0?.ResponseStatus === 4 || _retryResult0?.Error?.ErrorCode === 6) {
          return res.status(502).json({
            code: "TBO_AUTH_PERSISTENT_FAILURE",
            message: "Authentication failed after retry. Please try again later.",
          });
        }
      }
    } catch (bookErr: any) {
      const isTimeout = bookErr?.name === "AbortError";
      bookTimedOut = true;
      sbtLogger.warn("TBO Hotel Book call failed, verifying via GetBookingDetail", {
        userId: req.user?.id, isTimeout, error: bookErr?.message, clientRef,
      });
      logTBOCall({
        method: "HotelBook",
        traceId: `hotel-book-${clientRef}`,
        clientReferenceId: clientRef,
        request: tboPayload,
        response: { error: bookErr?.message, isTimeout },
        durationMs: Date.now() - t0,
      });
    }

    // Happy path: Book call succeeded with a response
    if (data && !bookTimedOut) {
      const bookTraceId = data?.BookResult?.TraceId || BookingCode.split("!TB!")[2] || "hotel-book";
      logTBOCall({
        method: "HotelBook",
        traceId: bookTraceId,
        clientReferenceId: clientRef,
        bookingId: data?.BookResult?.BookingId,
        request: tboPayload,
        response: data,
        durationMs: Date.now() - t0,
      });


      let result = data?.BookResult || data;

      // CROSS-003: explicit handling for ResponseStatus 2/3/5 in Book flow.
      const bookRS = result?.ResponseStatus;
      if (bookRS === 2) {
        const errMsg = result?.Error?.ErrorMessage || "TBO booking failed (ResponseStatus=2)";
        sbtLogger.error("TBO Book ResponseStatus=2 (Failed)", { userId: req.user?.id, clientRef, errMsg });
        SBTHotelBooking.findOneAndUpdate({ clientReferenceId: clientRef }, { $set: { status: "FAILED", failureReason: errMsg, ..._failedAudit } }).catch(() => {});
        return res.status(502).json({ code: "TBO_FAILED", error: errMsg, responseStatus: 2 });
      }
      if (bookRS === 3) {
        const errMsg = result?.Error?.ErrorMessage || "Invalid booking request (ResponseStatus=3)";
        sbtLogger.error("TBO Book ResponseStatus=3 (InvalidRequest)", { userId: req.user?.id, clientRef, errMsg });
        SBTHotelBooking.findOneAndUpdate({ clientReferenceId: clientRef }, { $set: { status: "FAILED", failureReason: errMsg, ..._failedAudit } }).catch(() => {});
        // Friendly mapping: TBO returns "Corporate booking is not allowed" when the rate
        // rejects IsCorporate even though our pre-check passed. Surface a clear next step.
        if (/corporate booking is not allowed/i.test(errMsg)) {
          return res.status(400).json({
            code: "CORPORATE_NOT_ALLOWED_ON_RATE",
            error: "This hotel doesn't accept Corporate bookings. Please switch to Personal booking and try again.",
            responseStatus: 3,
          });
        }
        return res.status(400).json({ code: "TBO_INVALID_REQUEST", error: errMsg, responseStatus: 3 });
      }
      if (bookRS === 5) {
        sbtLogger.error("TBO Book ResponseStatus=5 (InvalidCredentials)", { userId: req.user?.id, clientRef });
        SBTHotelBooking.findOneAndUpdate({ clientReferenceId: clientRef }, { $set: { status: "FAILED", failureReason: "TBO credential failure", ..._failedAudit } }).catch(() => {});
        return res.status(502).json({ code: "TBO_INVALID_CREDENTIALS", error: "Authentication configuration error. Please contact support.", responseStatus: 5 });
      }

      // IsPriceChanged=true: TBO requires re-send with updated NetAmount (TBO doc §3411)
      if (result?.IsPriceChanged === true) {
        const newNetAmount: number | undefined =
          result?.NetAmount ??
          result?.HotelResult?.[0]?.Rooms?.[0]?.NetAmount;
        // A higher supplier price is never accepted: the customer paid the quoted
        // price, so stop (the checkout refunds and asks for a fresh search). A lower
        // one is re-sent as TBO requires.
        if (typeof newNetAmount === "number" && typeof NetAmount === "number" && newNetAmount > NetAmount) {
          sbtLogger.warn("Book IsPriceChanged=true with a HIGHER price — not accepted", {
            original: NetAmount, updated: newNetAmount, userId: req.user?.id, clientRef,
          });
          SBTHotelBooking.findOneAndUpdate(
            { clientReferenceId: clientRef },
            { $set: { status: "FAILED", failureReason: `FARE_CHANGED: supplier price rose ${NetAmount} → ${newNetAmount}`, ..._failedAudit } },
          ).catch(() => {});
          return res.status(409).json({
            code: "FARE_CHANGED",
            error: "The room price went up before your booking could be confirmed. Please search again for the latest price.",
          });
        }
        if (typeof newNetAmount === "number" && newNetAmount > 0) {
          priceChangedDuringBook = true;
          priceChangeAmount = newNetAmount - (typeof NetAmount === "number" ? NetAmount : 0);
          sbtLogger.info("Book IsPriceChanged=true — retrying with new NetAmount", {
            original: NetAmount, updated: newNetAmount, userId: req.user?.id,
          });
          bookedNetAmount = newNetAmount;
          const retryPayload = { ...tboPayload, NetAmount: newNetAmount };
          try {
            const retryController = new AbortController();
            const retryTimer = setTimeout(() => retryController.abort(), 120_000);
            let retryData: any;
            try {
              const retryT0 = Date.now();
              assertSupplierWriteAllowed("hotelBook"); // services/houseSbt.ts
              const retryRes = await fetch(
                TBO_URLS.BOOK,
                {
                  method: "POST",
                  headers: { "Content-Type": "application/json", Authorization: hotelAuthHeader() },
                  body: JSON.stringify(retryPayload),
                  signal: retryController.signal,
                }
              );
              retryData = (await retryRes.json()) as any;
              logTBOCall({
                method: "HotelBook-PriceRetry",
                traceId: `hotel-book-retry-${clientRef}`,
                clientReferenceId: clientRef,
                bookingId: retryData?.BookResult?.BookingId,
                request: retryPayload,
                response: retryData,
                durationMs: Date.now() - retryT0,
              });
            } finally {
              clearTimeout(retryTimer);
            }
            const retryResult = retryData?.BookResult || retryData;
            if (retryResult?.IsPriceChanged === true) {
              // TBO's own answer: the price moved again, nothing was booked.
              SBTHotelBooking.findOneAndUpdate(
                { clientReferenceId: clientRef, status: "PENDING" },
                { $set: { status: "FAILED", failureReason: "FARE_CHANGED: price changed again on the re-sent Book", ..._failedAudit } },
              ).catch(() => {});
              return res.status(409).json({
                code: "FARE_CHANGED",
                error: "The room price changed during booking. Please start a fresh search with the updated price.",
              });
            }
            data = retryData;
            result = retryResult;
          } catch (retryErr: any) {
            // F1: the re-sent Book (new NetAmount) may have booked the room even
            // though its reply never came. Never fall back to the first reply
            // (IsPriceChanged, no BookingId → "failed" → refund): the outcome is
            // unknown until TBO's record says otherwise.
            sbtLogger.error("Book IsPriceChanged retry got no reply — outcome UNCERTAIN", {
              error: retryErr?.message, isTimeout: retryErr?.name === "AbortError", userId: req.user?.id, clientRef,
            });
            logTBOCall({
              method: "HotelBook-PriceRetry",
              traceId: `hotel-book-retry-${clientRef}`,
              clientReferenceId: clientRef,
              request: retryPayload,
              response: { error: retryErr?.message, isTimeout: retryErr?.name === "AbortError" },
              durationMs: Date.now() - t0,
            });
            return uncertainReply(`price-change re-Book got no reply (${retryErr?.name === "AbortError" ? "timeout" : retryErr?.message || "error"})`);
          }
        }
      }

      // BOOK-018: IsCancellationPolicyChanged requires re-confirmation — surface to frontend.
      // IsPriceChanged is handled above via auto-retry; CancelPolicy change has no auto-extractable
      // field to re-send, so we require explicit user acceptance before re-booking.
      // When the frontend re-sends with isCancellationPolicyChangedAccepted=true, skip this gate.
      if (result?.IsCancellationPolicyChanged === true && req.body?.isCancellationPolicyChangedAccepted !== true) {
        sbtLogger.warn("Book IsCancellationPolicyChanged=true — returning 409 for user acceptance", {
          userId: req.user?.id, clientRef, BookingCode,
        });
        return res.status(409).json({
          code: "BOOKING_TERMS_CHANGED",
          message: "The cancellation policy for this room has changed. Please review and accept the new policy to continue.",
          isCancellationPolicyChanged: true,
          updatedCancellationPolicy: result?.CancelPolicies ?? result?.CancellationPolicies ?? [],
          bookingCode: BookingCode,
        });
      }

      const bookingId = Number(result?.BookingId);
      const status = (result?.HotelBookingStatus || result?.BookingStatus || "").toLowerCase();

      // Supplier returns BookingId: 0 and null status when the booking is rejected
      // (e.g. expired BookingCode, insufficient inventory, session timeout).
      // Treat this as a hard failure — never surface it as success.
      if (!bookingId && !status) {
        const providerError =
          result?.Error?.ErrorMessage ||
          data?.BookResult?.Error?.ErrorMessage ||
          data?.Error?.ErrorMessage ||
          "Booking rejected (BookingId: 0)";
        const providerCode =
          result?.Error?.ErrorCode ??
          data?.BookResult?.Error?.ErrorCode ??
          data?.Error?.ErrorCode ??
          null;
        sbtLogger.error("Hotel booking rejected by supplier — BookingId: 0", {
          providerError, providerCode, bookingMode, userId: req.user?.id, BookingCode,
        });
        SBTHotelBooking.findOneAndUpdate(
          { clientReferenceId: clientRef },
          { $set: { status: "FAILED", failureReason: providerError, ..._failedAudit } },
        ).catch(() => {});
        return res.status(502).json({
          ok: false,
          error: "Plumtrips could not confirm this reservation. Please try again or contact support.",
          BookingId: 0,
        });
      }

      // If TBO returned a BookingId but status is unclear, verify
      if (bookingId && status !== "confirmed" && status !== "vouchered") {
        try {
          const verified = await verifyBookingStatus(bookingId);
          const verifiedStatus = (verified?.HotelBookingStatus || verified?.BookingStatus || "").toLowerCase();
          if (verifiedStatus === "confirmed" || verifiedStatus === "vouchered") {
            return sendSuccessAndVoucher(verified, data);
          }
        } catch { /* fall through to return original result */ }
      }

      return sendSuccessAndVoucher(result, data);
    }

    // Timeout/error path: verify booking status via GetBookingDetail
    // TBO may have processed the booking despite the timeout
    // We don't have a BookingId yet, so we need to search by ClientReferenceId
    // Unfortunately GetBookingDetail requires BookingId, so we check if the
    // error response contained a partial BookingId
    const partialBookingId = Number(data?.BookResult?.BookingId || data?.BookingId || 0);

    if (partialBookingId) {
      try {
        const verified = await verifyBookingStatus(partialBookingId);
        const verifiedStatus = (verified?.HotelBookingStatus || verified?.BookingStatus || "").toLowerCase();

        if (verifiedStatus === "confirmed" || verifiedStatus === "vouchered") {
          sbtLogger.info("Hotel booking confirmed via GetBookingDetail after timeout", {
            BookingId: partialBookingId, userId: req.user?.id,
          });
          return sendSuccessAndVoucher(verified, { recovered: true, original: data });
        }

        if (verifiedStatus === "failed" || verifiedStatus === "cancelled") {
          // TBO's own record: not booked.
          SBTHotelBooking.findOneAndUpdate(
            { clientReferenceId: clientRef, status: "PENDING" },
            { $set: { status: "FAILED", bookingId: String(partialBookingId), failureReason: `TBO status after Book timeout: ${verifiedStatus}`, ..._failedAudit } },
          ).catch(() => {});
          return res.status(502).json({
            ok: false,
            error: `The reservation could not be confirmed. Please try again or contact Plumtrips support.`,
            HotelBookingStatus: verifiedStatus,
            BookingId: partialBookingId,
          });
        }

        // Status is pending or unknown
        return uncertainReply(`Book timed out; TBO status "${verifiedStatus || "unknown"}"`, { bookingId: partialBookingId });
      } catch (verifyErr: any) {
        sbtLogger.error("GetBookingDetail also failed after Book timeout", {
          BookingId: partialBookingId, userId: req.user?.id,
          error: verifyErr?.message,
        });
        return uncertainReply("Book timed out; GetBookingDetail failed", { bookingId: partialBookingId });
      }
    }

    // No BookingId in response — TBO may or may not have booked it. Kept
    // UNCERTAIN: the TBO check looks it up by the Book's TraceId; Ops get the
    // ClientReferenceId to look it up in the TBO portal.
    sbtLogger.warn("Hotel book timed out with no BookingId — outcome UNCERTAIN", {
      clientRef, userId: req.user?.id, bookingMode,
    });
    return uncertainReply("Book got no reply and no BookingId");
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Hotel booking failed";
    sbtLogger.error("Hotel booking failed", { userId: req.user?.id, error: msg, bookAttempted });
    // After the TBO Book request may have left, an error is not a failure:
    // the room may be booked. UNCERTAIN, never FAILED (which would refund).
    if (bookAttempted && clientRef && !res.headersSent) {
      return uncertainReply(`error after the Book call: ${msg}`);
    }
    if (clientRef) {
      SBTHotelBooking.findOneAndUpdate(
        { clientReferenceId: clientRef },
        { $set: { status: "FAILED", failureReason: msg } },
      ).catch(() => {});
    }
    res.status(500).json({ error: msg });
  }
});

// ─── 6b. GET /voucher/:bookingId ─────────────────────────────────────────────

/** PLUMBOX-006: Extract key voucher fields from raw TBO GenerateVoucherResult for frontend display. */
function extractVoucherSummary(voucherData: any) {
  const gvr = voucherData?.GenerateVoucherResult;
  if (!gvr) return null;
  return {
    confirmationNo: gvr.ConfirmationNo ?? gvr.BookingRefNo ?? null,
    bookingRefNo: gvr.BookingRefNo ?? null,
    invoiceNumber: gvr.InvoiceNumber ?? null,
    hotelBookingStatus: gvr.HotelBookingStatus ?? null,
    hotelName: gvr.HotelName ?? gvr.HotelDetails?.HotelName ?? null,
    checkIn: gvr.HotelDetails?.CheckInDate ?? null,
    checkOut: gvr.HotelDetails?.CheckOutDate ?? null,
    guestName: gvr.HotelDetails?.GuestName ?? null,
    roomType: gvr.HotelDetails?.RoomTypeName ?? null,
    // No TotalFare / NetAmount: the supplier figures are our cost, not the customer price.
  };
}

router.get("/voucher/:bookingId", requireAuth, async (req: any, res: any) => {
  try {
    if (await maybeRouteToDemoSimulator(req, res, "hotel-voucher")) return;
    const booking = await SBTHotelBooking.findOne({ bookingId: req.params.bookingId, userId: req.user?._id ?? req.user?.id }).lean();
    if (!booking) return res.status(404).json({ error: "Booking not found" });

    // Spec line 21 (cert blocker): de-dupe is mandatory.
    // Belt-and-braces with POST /generate-voucher — same idempotency rule.
    if (booking.isVouchered === true || booking.voucherStatus === "GENERATED") {
      sbtLogger.info("GET /voucher idempotency hit — booking already vouchered", {
        bookingId: booking.bookingId,
        voucherStatus: booking.voucherStatus,
      });
      return res.json({
        ok: true,
        voucherStatus: booking.voucherStatus || "GENERATED",
        voucherData: stripHotelCost(booking.tboVoucherData ?? null),
        deduplicated: true,
      });
    }

    if (booking.tboVoucherData) {
      return res.json({
        ok: true,
        voucherStatus: booking.voucherStatus,
        voucherData: stripHotelCost(booking.tboVoucherData),
        voucherSummary: extractVoucherSummary(booking.tboVoucherData),
      });
    }

    // Voucher not generated yet — try generating now
    const numericId = Number(req.params.bookingId);
    if (!numericId) return res.status(400).json({ error: "Invalid booking ID" });

    const voucherRes = await generateHotelVoucher(numericId);
    const status = voucherRes?.GenerateVoucherResult?.ResponseStatus === 1 ? "GENERATED" : "FAILED";

    await SBTHotelBooking.findByIdAndUpdate(booking._id, {
      tboVoucherData: voucherRes,
      voucherStatus: status,
    }).catch(() => {});

    res.json({ ok: true, voucherStatus: status, voucherData: stripHotelCost(voucherRes), voucherSummary: extractVoucherSummary(voucherRes) });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Voucher retrieval failed";
    res.status(500).json({ error: msg });
  }
});

// ─── 6c. POST /bookings/:id/generate-voucher ─────────────────────────────────

router.post("/bookings/:id/generate-voucher", requireAuth, requireSBT, requireHotelAccess, ...sbtBookerGuards, requireSBTStaffDirect, paymentGate("hotel-voucher"), async (req: any, res: any) => {
  try {
    if (await maybeRouteToDemoSimulator(req, res, "hotel-generate-voucher")) return;
    const booking = await SBTHotelBooking.findOne({
      _id: req.params.id,
      userId: req.user?._id ?? req.user?.id ?? req.user?.sub,
    });
    if (!booking) return res.status(404).json({ error: "Booking not found" });

    // Spec line 21 (cert blocker): de-dupe is mandatory.
    // If this booking has already been vouchered, do not call TBO again — return current state.
    if (booking.isVouchered === true || booking.voucherStatus === "GENERATED") {
      sbtLogger.info("GenerateVoucher idempotency hit — booking already vouchered", {
        bookingId: booking.bookingId,
        voucherStatus: booking.voucherStatus,
      });
      return res.json({
        ok: true,
        voucherStatus: booking.voucherStatus || "GENERATED",
        voucherData: stripHotelCost(booking.tboVoucherData ?? null),
        deduplicated: true,
      });
    }

    if (!booking.isHeld) return res.status(400).json({ error: "Booking is not in held state" });

    if (booking.lastVoucherDate && new Date() > booking.lastVoucherDate) {
      return res.status(400).json({ error: "Hold period has expired — booking may have been auto-cancelled by the supplier" });
    }

    const numericId = Number(booking.bookingId);
    if (!numericId) return res.status(400).json({ error: "Invalid booking ID" });

    // ── Optional payment before generating voucher ────────────────────
    const { paymentId, walletPayment, panData } = req.body as {
      paymentId?: string;
      walletPayment?: boolean;
      // POST-001: panData supplied by frontend for HOLD+PanMandatory bookings.
      panData?: { isCorporate?: boolean; passengers: Array<{ paxId: string; PAN: string }> };
    };

    // Payment is enforced by paymentGate("hotel-voucher") before this handler runs:
    // a verified Razorpay payment for this booking, or the business-wallet limit
    // reserved for its server price. Record which one paid.
    const voucherPay = (req as any).sbtPayment;
    void paymentId; void walletPayment;
    if (voucherPay) {
      await SBTHotelBooking.findByIdAndUpdate(booking._id, { $set: {
        paymentMode: voucherPay.mode === "OFFICIAL" ? "official" : "personal",
        paymentStatus: "paid",
        // What the payment row charged for this voucher — never the hold's browser figure.
        totalFare: Number(voucherPay.amount) || 0,
        // Snapshots from the payment row (spec §3.6 / §3.7).
        ...(voucherPay.mode === "OFFICIAL" && voucherPay.walletMode ? { walletMode: voucherPay.walletMode } : {}),
        ...(voucherPay.billTo ? { billTo: voucherPay.billTo } : {}),
        ...(voucherPay.bookedForCustomerId ? { bookedForCustomerId: voucherPay.bookedForCustomerId } : {}),
        ...(voucherPay.razorpayPaymentId ? { paymentId: voucherPay.razorpayPaymentId } : {}),
        ...(voucherPay.razorpayOrderId ? { razorpayOrderId: voucherPay.razorpayOrderId, razorpayAmount: voucherPay.amountPaise } : {}),
      } }).catch(() => {});
    }

    // POST-001: Build PAN payload for HOLD+PanMandatory bookings.
    // Prefer the PAN persisted on paxDetails (captured at HOLD, backfilled by
    // the deferred status check) so vouchering works silently. Fall back to the
    // frontend modal's panData only for adults whose stored pan is missing.
    let voucherPanPayload: import("../services/tbo.hotel.service.js").VoucherPanPayload | undefined;
    if (booking.paxDetails?.length) {
      const modalPanByPaxId = new Map(
        (panData?.passengers ?? [])
          .filter((pr) => pr.PAN?.trim())
          .map((pr) => [pr.paxId, pr.PAN.trim().toUpperCase()]),
      );
      const hotelPassenger = (booking.paxDetails as any[])
        .filter((p: any) => Number(p?.paxType) === 1 && p?.paxId)
        .map((p: any) => {
          const storedPan = String(p?.pan ?? "").trim().toUpperCase();
          const PAN = storedPan || modalPanByPaxId.get(String(p.paxId)) || "";
          return { PaxId: String(p.paxId), PAN };
        })
        .filter((hp) => hp.PAN);
      if (hotelPassenger.length > 0) {
        voucherPanPayload = {
          // isCorporate is sourced only from the stored booking flag.
          isCorporate: booking.isCorporateBooking === true,
          hotelRoomsDetails: [{ hotelPassenger }],
        };
      }
    }

    const voucherRes = await generateHotelVoucher(numericId, voucherPanPayload);
    const gvr = voucherRes?.GenerateVoucherResult;

    // Use the helper to classify the response. Three outcomes possible:
    //   1. success === true        → voucher generated; persist CONFIRMED state.
    //   2. isBalanceError === true → agency wallet insufficient; return 402 (existing behaviour).
    //   3. isAlreadyGenerated      → spec line 2510: call GetBookingDetail and reconcile.
    //   4. plain failure           → persist FAILED state, return 502.
    const classified = deriveStateFromVoucherResponse(gvr);

    // Subcase 2: agency balance insufficient — preserve existing 402 contract.
    if (classified.isBalanceError) {
      console.debug('[GEN-VOUCHER] TBO agency balance insufficient', {
        tboErrorCode: classified.tboErrorCode,
        tboErrorMsg: classified.tboErrorMessage,
      });
      return res.status(402).json({
        requiresPayment: true,
        amount: booking.totalFare ?? 0,
        bookingId: booking._id,
        message: "Agency wallet balance insufficient to confirm this booking",
        code: "PAYMENT_REQUIRED",
        tboError: classified.tboErrorMessage,
      });
    }

    // Subcase 3: TBO says voucher already exists — reconcile via GetBookingDetail per spec line 2510.
    // Do NOT write voucherStatus: 'FAILED' — that's the bug that corrupted booking 2122164.
    if (classified.isAlreadyGenerated) {
      sbtLogger.info("GenerateVoucher returned 'already generated' — reconciling via GetBookingDetail", {
        bookingId: booking.bookingId,
        tboErrorMsg: classified.tboErrorMessage,
      });
      try {
        const detail = await getBookingDetail([{ mode: "bookingId", bookingId: numericId }]);
        const detailVouchered = detail?.VoucherStatus === true || detail?.HotelBookingStatus === "Confirmed";
        if (detailVouchered) {
          // TBO confirms the voucher exists. Persist the reconciled state.
          try {
            await SBTHotelBooking.findByIdAndUpdate(booking._id, {
              $set: {
                isHeld: false,
                isVouchered: true,
                status: "CONFIRMED",
                voucherStatus: "GENERATED",
                voucherGeneratedAt: new Date(),
                // GenerateVoucher (idempotent reconcile path) is itself the TBO
                // authoritative confirmation. Mark the deferred status check
                // complete so FE gates (Confirming… pill, voucher PDF buttons,
                // Confirmed-page mode) flip immediately and the cron sweep drains
                // this booking.
                statusCheckDone: true,
                pendingStatusCheckAt: null,
                tboVoucherData: voucherRes,
                bookingDetailRaw: detail,
                bookingDetailFetched: true,
                bookingDetailFetchedAt: new Date(),
                ...(detail?.InvoiceNo ? { invoiceNumber: detail.InvoiceNo } : {}),
                ...(detail?.ConfirmationNo ? { confirmationNo: detail.ConfirmationNo } : {}),
                // TraceId — spec line 15.
                ...(detail?.TraceId ? { traceId: String(detail.TraceId) } : {}),
                ...(detail?.TBOReferenceNo ? { tboReferenceNo: String(detail.TBOReferenceNo) } : {}),
              },
            });
          } catch (persistErr) {
            sbtLogger.error("[VOUCHER] Already-generated reconciliation $set failed", {
              bookingId: booking.bookingId,
              err: persistErr instanceof Error ? persistErr.message : String(persistErr),
              stack: persistErr instanceof Error ? persistErr.stack : undefined,
            });
            throw persistErr;
          }
          if ((booking as any).sbtRequestId) {
            await markRequestBooked((booking as any).sbtRequestId, booking.workspaceId, { hotelBookingId: booking._id }, booking.toObject());
          }
          return res.json({
            ok: true,
            voucherStatus: "GENERATED",
            reconciled: true,
            voucherData: stripHotelCost(voucherRes),
            bookingDetail: stripHotelCost(detail),
          });
        }
        // Detail says the voucher is NOT confirmed — surface as failure but do not corrupt state.
        sbtLogger.warn("GetBookingDetail reconciliation did not confirm voucher", {
          bookingId: booking.bookingId,
          detailVoucherStatus: detail?.VoucherStatus,
          detailBookingStatus: detail?.HotelBookingStatus,
        });
        return res.status(502).json({
          error: "Voucher state could not be reconciled — please retry or contact support",
          voucherData: stripHotelCost(voucherRes),
          bookingDetail: stripHotelCost(detail),
        });
      } catch (reconcileErr: any) {
        sbtLogger.error("GetBookingDetail reconciliation failed", {
          bookingId: booking.bookingId,
          err: reconcileErr?.message,
        });
        return res.status(502).json({
          error: "Voucher reconciliation failed — please retry",
          voucherData: stripHotelCost(voucherRes),
        });
      }
    }

    // Subcase 1: success → persist derived state from the helper.
    if (classified.success && classified.derivedOnSuccess) {
      // Belt-and-suspenders: GenerateVoucher response does not include TBOReferenceNo
      // (per TBO Hotel Universal API spec — only GetBookingDetail returns it). To make sure the
      // confirmed page shows the supplier reference rather than "Hotel reference pending",
      // (a) try to read it from any bookingDetailRaw already stored at Held-time, then
      // (b) if absent, await a fresh GetBookingDetail call (user is on the confirmation page waiting).
      const existingBookingDetailRaw = (booking as any)?.bookingDetailRaw;
      let resolvedTboReferenceNo: string | null =
        existingBookingDetailRaw?.TBOReferenceNo ? String(existingBookingDetailRaw.TBOReferenceNo) : null;

      let freshDetailRaw: any = null;
      if (!resolvedTboReferenceNo && numericId) {
        try {
          const detail = await getBookingDetail([{ mode: "bookingId", bookingId: numericId }]);
          if (detail) {
            freshDetailRaw = detail;
            if (detail.TBOReferenceNo) {
              resolvedTboReferenceNo = String(detail.TBOReferenceNo);
            }
            sbtLogger.info("[VOUCHER] Post-voucher GetBookingDetail fetched for tboReferenceNo", {
              bookingId: numericId,
              tboReferenceNoFound: !!resolvedTboReferenceNo,
            });
          }
        } catch (postVoucherDetailErr) {
          sbtLogger.warn("[VOUCHER] Post-voucher GetBookingDetail failed; tboReferenceNo will be backfilled later", {
            bookingId: numericId,
            err: postVoucherDetailErr instanceof Error ? postVoucherDetailErr.message : String(postVoucherDetailErr),
          });
        }
      }

      try {
        await SBTHotelBooking.findByIdAndUpdate(booking._id, {
          $set: {
            ...classified.derivedOnSuccess,
            voucherGeneratedAt: new Date(),
            // GenerateVoucher success is itself the TBO authoritative confirmation
            // for Hold→Voucher conversions. Mark the deferred status check complete
            // so FE gates (Confirming… pill, voucher PDF buttons, Confirmed-page
            // mode) flip immediately and the cron sweep drains this booking.
            statusCheckDone: true,
            pendingStatusCheckAt: null,
            tboVoucherData: voucherRes,
            // TraceId — spec line 15. GenerateVoucher response carries the same TraceId from the session.
            ...(gvr?.TraceId ? { traceId: String(gvr.TraceId) } : {}),
            ...(gvr?.InvoiceNumber ? { invoiceNumber: String(gvr.InvoiceNumber) }
               : freshDetailRaw?.InvoiceNo ? { invoiceNumber: String(freshDetailRaw.InvoiceNo) } : {}),
            ...(gvr?.ConfirmationNo ? { confirmationNo: String(gvr.ConfirmationNo) } : {}),
            ...(resolvedTboReferenceNo ? { tboReferenceNo: resolvedTboReferenceNo } : {}),
            ...(freshDetailRaw ? {
              bookingDetailRaw: freshDetailRaw,
              bookingDetailFetched: true,
              bookingDetailFetchedAt: new Date(),
            } : {}),
          },
        });
        sbtLogger.info("[VOUCHER] Post-success persistence completed", {
          bookingId: booking.bookingId,
          invoiceNumber: gvr?.InvoiceNumber || freshDetailRaw?.InvoiceNo || null,
          tboReferenceNo: resolvedTboReferenceNo,
        });
      } catch (persistErr) {
        sbtLogger.error("[VOUCHER] Post-success $set failed — DB write threw", {
          bookingId: booking.bookingId,
          err: persistErr instanceof Error ? persistErr.message : String(persistErr),
          stack: persistErr instanceof Error ? persistErr.stack : undefined,
        });
        throw persistErr;
      }
      sbtLogger.info("Hotel hold booking vouchered", {
        bookingId: booking.bookingId,
        userId: req.user?.id,
      });
      // The hold is now paid and vouchered: its L1 request (linked at hold time) is BOOKED.
      if ((booking as any).sbtRequestId) {
        await markRequestBooked((booking as any).sbtRequestId, booking.workspaceId, { hotelBookingId: booking._id }, booking.toObject());
      }
      return res.json({
        ok: true,
        voucherStatus: classified.derivedOnSuccess.voucherStatus,
        voucherData: stripHotelCost(voucherRes),
      });
    }

    // Subcase 4: plain failure — persist FAILED state.
    const errMsg = classified.tboErrorMessage || "Voucher generation failed at supplier";
    console.debug('[GEN-VOUCHER] failed — TBO error:', errMsg, '| ResponseStatus:', gvr?.ResponseStatus);
    await SBTHotelBooking.findByIdAndUpdate(booking._id, {
      $set: { voucherStatus: "FAILED", tboVoucherData: voucherRes },
    });
    return res.status(502).json({ error: errMsg, voucherData: stripHotelCost(voucherRes) });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Voucher generation failed";
    res.status(500).json({ error: msg });
  }
});

// ─── 7. POST /bookings/save ──────────────────────────────────────────────────

router.post("/bookings/save", requireAuth, requireSBT, requireHotelAccess, ...sbtBookerGuards, async (req: any, res: any) => {
  try {
    const userId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    if (!userId) return res.status(401).json({ error: "Not authenticated" });

    const b = req.body;

    // Booking an L1's request: only its assigned booker / a Workspace Leader may,
    // only while PENDING (services/sbtRequestBooking.ts); any other id is not linked.
    const linkedRequest = b.sbtRequestId ? await bookableRequest(req, b.sbtRequestId, "hotel") : null;
    if (b.sbtRequestId && !linkedRequest) {
      sbtLogger.warn("[hotel-save] sbtRequestId not bookable by this user — not linked", { sbtRequestId: String(b.sbtRequestId) });
    }

    // Task 7: Check if webhook already created/confirmed this booking
    if (b.razorpayOrderId) {
      const existing = await SBTHotelBooking.findOne({ razorpayOrderId: b.razorpayOrderId, userId, workspaceId: req.workspaceObjectId });
      if (existing && existing.status === "CONFIRMED") {
        // Webhook beat the frontend — update with any missing details
        existing.bookingId = b.bookingId || existing.bookingId;
        existing.confirmationNo = b.confirmationNo || existing.confirmationNo;
        existing.bookingRefNo = b.bookingRefNo || existing.bookingRefNo;
        existing.guests = b.guests?.length ? guestsForSave(b.guests) : existing.guests;
        existing.hotelCode = b.hotelCode || existing.hotelCode;
        existing.hotelName = b.hotelName || existing.hotelName;
        existing.roomName = b.roomName || existing.roomName;
        await existing.save();
        return res.json({ ok: true, booking: customerHotelBooking(existing), webhookRecovered: true });
      }
    }

    // Payment facts come from the server's payment row (services/sbtPaymentGate.ts),
    // never the body.
    const payFacts = b.isHeld ? null : await paymentFactsForSave(req, "HOTEL", {
      razorpayOrderId: b.razorpayOrderId,
      clientReferenceId: b.clientReferenceId,
      tboBookingId: b.bookingId,
    });
    // No server payment row (Razorpay claim or wallet reservation) → no paid
    // booking: the amount and "official" flag would otherwise come from the
    // browser, and a cancellation would credit them back to the monthly limit.
    if (!b.isHeld && !payFacts && req.user?.isDemoUser !== true) {
      return res.status(402).json({ error: "Payment is required before this booking can be saved", code: "PAYMENT_REQUIRED" });
    }
    // A hold is unpaid: its amount is the server price /book stamped on the
    // booking (serverSellingTotal), and it is not an official booking until
    // generate-voucher records the payment row that paid for it.
    let heldServerTotal = 0;
    if (b.isHeld) {
      const heldRefs: any[] = [];
      if (typeof b.clientReferenceId === "string" && b.clientReferenceId) heldRefs.push({ clientReferenceId: b.clientReferenceId });
      if (b.bookingId && String(b.bookingId) !== "0") heldRefs.push({ bookingId: String(b.bookingId) });
      const held: any = heldRefs.length
        ? await SBTHotelBooking.findOne({ userId, workspaceId: req.workspaceObjectId, $or: heldRefs }).select("serverSellingTotal").lean()
        : null;
      heldServerTotal = Math.round(Number(held?.serverSellingTotal) || 0);
    }

    // A TEST hold (services/houseSbt.ts — its /book was simulated) can never
    // book an approval request: those are always real.
    if (linkedRequest && typeof b.clientReferenceId === "string" && b.clientReferenceId) {
      const testHold = await SBTHotelBooking.exists({
        clientReferenceId: b.clientReferenceId, userId, workspaceId: req.workspaceObjectId, isTest: true,
      });
      if (testHold) {
        return res.status(409).json({ error: "A test booking cannot book an approval request", code: "TEST_BOOKING_NOT_FOR_REQUEST" });
      }
    }

    // GAP-01: Shared booking data for both pre-persist update and fresh create paths.
    const _bookingData = {
      userId,
      customerId: (req.user as any)?.customerId ?? undefined,
      sbtRequestId: linkedRequest ? linkedRequest._id : undefined,
      workspaceId: req.workspaceObjectId,
      bookingId: b.bookingId || "",
      confirmationNo: b.confirmationNo || "",
      bookingRefNo: b.bookingRefNo || "",
      invoiceNumber: b.invoiceNumber || b.InvoiceNumber || "",
      hotelCode: b.hotelCode || "",
      hotelName: b.hotelName || "",
      cityName: tidyCityName(b.cityName),
      cityCode: String(b.cityCode || b.CityCode || "").trim(),
      countryCode: b.countryCode || b.CountryCode || b.GuestNationality || "IN",
      checkIn: b.checkIn,
      checkOut: b.checkOut,
      rooms: b.rooms || 1,
      guests: guestsForSave(b.guests),
      roomName: b.roomName || "",
      mealType: b.mealType || "",
      totalFare: payFacts ? payFacts.amount : b.isHeld ? heldServerTotal : b.totalFare,
      // netAmount / recommendedSellingRate / agentCommission / tds / isPublishedFare,
      // the price change at Book and the supplier's raw Book response were written
      // by /book from the server quote — never taken from this body.
      cancellationPolicyText:
        typeof b.cancellationPolicyText === "string" ? b.cancellationPolicyText : null,
      currency: b.currency || "INR",
      // Only kept when /book left no server value (withServerPolicies); unknown stays null.
      isRefundable: typeof b.isRefundable === "boolean" ? b.isRefundable : null,
      cancelPolicies: b.cancelPolicies || [],
      // status / isHeld / isVouchered / failureReason: never from this body —
      // see serverState below.
      paymentStatus: payFacts ? "paid" : "pending",
      paymentId: payFacts?.razorpayPaymentId || "",
      razorpayOrderId: payFacts?.razorpayOrderId || "",
      razorpayAmount: payFacts?.razorpayAmount || 0,
      lastVoucherDate: parseTBODate(b.lastVoucherDate) ?? undefined,
      lastCancellationDate: parseTBODate(b.lastCancellationDate),
      paymentMode: payFacts?.paymentMode ?? (b.isHeld ? "personal" : b.paymentMode === "official" ? "official" : "personal"),
      // Snapshots from the payment row (spec §3.6 / §3.7) — never from the body.
      ...(payFacts?.walletMode ? { walletMode: payFacts.walletMode } : {}),
      ...(payFacts?.billTo ? { billTo: payFacts.billTo } : {}),
      ...(payFacts?.bookedForCustomerId ? { bookedForCustomerId: payFacts.bookedForCustomerId } : {}),
      inclusion: typeof b.inclusion === "string" ? b.inclusion : "",
      rateConditions: Array.isArray(b.rateConditions) ? b.rateConditions.map(String) : [],
      amenities: Array.isArray(b.amenities) ? b.amenities.map(String) : [],
      supplements: Array.isArray(b.supplements) ? b.supplements : [],
      ...(b.rebookFromBookingId ? { rebookFromBookingId: String(b.rebookFromBookingId) } : {}),
      // TEST booking: from the server's payment row only (services/houseSbt.ts);
      // a test hold was already marked by its simulated /book.
      ...(payFacts?.isTest === true ? { isTest: true, testSimulated: true } : {}),
      bookedAt: new Date(),
    };

    // An area / hotel-name search has no searched city: the booking takes its
    // hotel's own city (hotel master, else stored HotelDetails) — never empty.
    if (!_bookingData.cityCode && _bookingData.hotelCode) {
      try {
        const home = (await hotelHomes([_bookingData.hotelCode])).get(String(_bookingData.hotelCode));
        if (home?.cityCode) _bookingData.cityCode = home.cityCode;
        if (home?.countryCode && !b.countryCode && !b.CountryCode) _bookingData.countryCode = home.countryCode;
      } catch (err: any) {
        sbtLogger.warn("[hotel-save] hotel city lookup failed", { hotelCode: _bookingData.hotelCode, err: err?.message });
      }
    }

    // The booking's state (status, hold, voucher, failure) is the server's: /book
    // wrote it on its record from TBO's reply (deriveStateFromBookResponse), and
    // this body never changes it. A booking with no server record yet starts
    // PENDING and its TBO check (≥120 s, jobs/deferred-status-check.ts) sets the
    // real state; with no TBO BookingId at all there is nothing booked.
    const realBookingId = !!b.bookingId && String(b.bookingId) !== "0";
    const serverInitialState: Record<string, unknown> = req.user?.isDemoUser === true
      ? { status: b.isHeld ? "HELD" : "CONFIRMED", isHeld: !!b.isHeld, isVouchered: !b.isHeld }
      : realBookingId
        ? {
            status: "PENDING", isHeld: false, isVouchered: false, voucherStatus: "PENDING",
            pendingStatusCheckAt: new Date(Date.now() + DEFERRED_STATUS_CHECK_DELAY_MS), statusCheckDone: false,
          }
        : { status: "FAILED", isHeld: false, isVouchered: false, failureReason: "No TBO booking id" };

    // GAP-01: If clientReferenceId is provided, try to fill in the pre-persist skeleton created
    // by /book, so we end up with ONE record (not two) for the same booking.
    // Using existing.set().save() triggers the TravelBooking post-save sync hook.
    let doc: any;
    const b_cref = typeof b.clientReferenceId === "string" ? b.clientReferenceId : "";
    // Only the caller's own bookings, in this workspace, can be filled in or updated.
    const ownScope = { userId, workspaceId: req.workspaceObjectId };
    // The supplier's real cancellation tiers (amounts included) were stamped by
    // /book from the quote; the browser only has the amount-free copy.
    const withServerPolicies = (existing: any) => {
      const data: Record<string, unknown> = { ..._bookingData };
      if (Array.isArray(existing?.cancelPolicies) && existing.cancelPolicies.length) delete data.cancelPolicies;
      // /book read the refund status from TBO; the browser's copy never replaces it.
      if (existing?.refundableFromTbo === true) delete data.isRefundable;
      // TBO's deadlines already on the record are never blanked by a body without them.
      if (existing?.lastCancellationDate && data.lastCancellationDate == null) delete data.lastCancellationDate;
      if (existing?.lastVoucherDate && data.lastVoucherDate == null) delete data.lastVoucherDate;
      return data;
    };
    if (b_cref) {
      const prePersist = await SBTHotelBooking.findOne({ clientReferenceId: b_cref, ...ownScope });
      if (prePersist) {
        if (prePersist.hotelName) {
          // Already fully saved — idempotent return (e.g. double submit, webhook race).
          return res.json({ ok: true, booking: customerHotelBooking(prePersist), idempotent: true });
        }
        // Pre-persist skeleton — update with full booking data and save (triggers post-save hook).
        prePersist.set(withServerPolicies(prePersist));
        doc = await prePersist.save();
      }
    }
    if (!doc) {
      // GAP-02: /book has historically already persisted a doc with this bookingId.
      // Upsert by bookingId so we don't create a duplicate. Fall back to create()
      // for TBO-failed bookings (bookingId "0" or empty) since those are
      // legitimately separate documents.
      const hasRealBookingId = realBookingId;
      try {
        if (hasRealBookingId) {
          const existingById = await SBTHotelBooking.findOne({ bookingId: String(_bookingData.bookingId), ...ownScope })
            .select("cancelPolicies refundableFromTbo lastCancellationDate lastVoucherDate").lean();
          doc = await SBTHotelBooking.findOneAndUpdate(
            { bookingId: String(_bookingData.bookingId), ...ownScope },
            {
              $set: { ...(b_cref ? { clientReferenceId: b_cref } : {}), ...withServerPolicies(existingById) },
              // Only a new record gets a state — an existing one keeps the server's.
              $setOnInsert: serverInitialState,
            },
            { upsert: true, new: true, setDefaultsOnInsert: true },
          );
        } else {
          doc = await SBTHotelBooking.create({
            ...(b_cref ? { clientReferenceId: b_cref } : {}),
            ..._bookingData,
            ...serverInitialState,
            raw: stripHotelCost(b.raw ?? null),
          });
        }
      } catch (dupErr: any) {
        // The booking id / reference belongs to someone else's booking.
        if (dupErr?.code === 11000) return res.status(409).json({ error: "Booking reference already in use" });
        throw dupErr;
      }
      sbtLogger.info("[SAVE] Booking persisted via " + (hasRealBookingId ? "upsert" : "create"), {
        bookingId: _bookingData.bookingId,
        _id: doc._id,
        isNew: doc.createdAt?.getTime() === doc.updatedAt?.getTime(),
      });
    }

    // Official (business wallet) spend is reserved by the payment gate before TBO
    // is called (services/sbtPaymentGate.ts reserveOfficial) — never counted here.

    // A paid booking for an L1's request moves it to BOOKED — a hold is unpaid,
    // so it only links (generate-voucher moves it when the hold is paid). Inside a
    // checkout, services/sbtFulfil.ts moves it once the checkout is complete.
    // The requester's email fires from the deferred status check (TBO asks to
    // wait ≥120s before trusting the Book state).
    if (linkedRequest && !b.isHeld && (payFacts || req.user?.isDemoUser === true) && !(req as any).sbtFulfil) {
      await markRequestBooked(linkedRequest._id, req.workspaceObjectId, { hotelBookingId: doc._id }, doc.toObject());
    }

    res.json({ ok: true, booking: customerHotelBooking(doc) });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Failed to save hotel booking";
    res.status(500).json({ error: msg });
  }
});

// ─── 9z. POST /bookings/check-status ─────────────────────────────────────────
// BUCKET-C-2: Booking Uncertain recovery — poll TBO for real booking status by clientReferenceId.

router.post("/bookings/check-status", requireAuth, async (req: any, res: any) => {
  try {
    const { clientReferenceId } = req.body ?? {};
    if (!clientReferenceId) {
      return res.status(400).json({ error: "clientReferenceId required" });
    }

    const booking = await SBTHotelBooking.findOne({ clientReferenceId }).lean();
    if (!booking) {
      return res.json({ found: false, clientReferenceId });
    }

    const numericId = booking.bookingId ? Number(booking.bookingId) : 0;

    // Reconciliation fields surfaced for FE voucher-gating (statusCheckDone === true
    // is the gate that flips the confirmation page from "Confirming..." to the
    // full voucher view).
    const reconciliation = {
      statusCheckDone: !!(booking as any).statusCheckDone,
      bookingDetailFetched: !!(booking as any).bookingDetailFetched,
      statusCheckAttempts: (booking as any).statusCheckAttempts ?? 0,
      status: booking.status,
      // F20: the saved voucher state, for the Confirmed page's voucher chip.
      voucherStatus: (booking as any).voucherStatus ?? null,
      isVouchered: (booking as any).isVouchered ?? null,
      bookOutcome: (booking as any).bookOutcome ?? null,
    };

    // If DB already has a confirmed/held booking, return immediately
    if (booking.status === "CONFIRMED" || booking.status === "HELD") {
      return res.json({
        found: true,
        bookingId: booking.bookingId,
        confirmationNo: booking.confirmationNo,
        bookingRefNo: booking.bookingRefNo,
        status: booking.status,
        isHeld: booking.isHeld ?? false,
        lastVoucherDate: booking.lastVoucherDate ?? null,
        tboReferenceNo: (booking as any).tboReferenceNo ?? null,
        ...reconciliation,
      });
    }

    if (!numericId) {
      // PENDING with no BookingId — TBO didn't receive the request
      return res.json({ found: false, clientReferenceId, dbStatus: booking.status, ...reconciliation });
    }

    // TBO cert compliance (B1): this route is a PURE DB READ. It must never
    // call HotelGetBookingDetail. The deferred status check
    // (jobs/deferred-status-check.ts — fires once at T+120s after Book and is
    // idempotent via the statusCheckDone atomic claim) is the single owner of
    // the GetBookingDetail call and writes status/tboReferenceNo/confirmationNo/
    // bookingRefNo/voucherStatus back to the DB. Until it runs, the frontend
    // poll receives the initial persisted HOLD/PENDING state — which is the
    // correct thing to show. Once the deferred check updates the DB, the
    // booking flips to CONFIRMED/HELD and is served by the early-return above.
    return res.json({
      found: false,
      clientReferenceId,
      bookingId: booking.bookingId,
      confirmationNo: booking.confirmationNo || "",
      bookingRefNo: booking.bookingRefNo || "",
      status: booking.status,
      dbStatus: booking.status,
      isHeld: booking.isHeld ?? false,
      voucherStatus: booking.voucherStatus ?? null,
      lastVoucherDate: booking.lastVoucherDate ?? null,
      lastStatusCheckAt: (booking as any).lastStatusCheckAt ?? null,
      tboReferenceNo: (booking as any).tboReferenceNo ?? null,
      ...reconciliation,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Status check failed";
    res.status(500).json({ error: msg });
  }
});

// ─── 9a. POST /bookings/sync-all-pending ─────────────────────────────────────

router.post("/bookings/sync-all-pending", requireAuth, async (req: any, res: any) => {
  try {
    const userId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    if (!userId) return res.status(401).json({ error: "Not authenticated" });

    const pendingBookings = await SBTHotelBooking.find({ userId, status: "PENDING", isDemo: { $ne: true }, testSimulated: { $ne: true } });
    if (pendingBookings.length === 0) {
      return res.json({ ok: true, synced: 0, updated: 0 });
    }

    let updated = 0;
    for (const doc of pendingBookings) {
      if (!doc.bookingId) continue;
      try {
        // Hotel REST API authenticates via Basic Auth ONLY — no body TokenId.
        const detailPayload = {
          EndUserIp: process.env.TBO_EndUserIp || "1.1.1.1",
          BookingId: Number(doc.bookingId) || 0,
        };
        const t0 = Date.now();
        const tboRes = await fetch(
          TBO_URLS.GET_BOOKING_DETAIL,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: hotelAuthHeader(),
            },
            body: JSON.stringify(detailPayload),
          }
        );
        const data = (await tboRes.json()) as any;
        logTBOCall({
          method: "HotelGetBookingDetail",
          traceId: `hotel-sync-${doc.bookingId}`,
          clientReferenceId: doc.clientReferenceId,
          bookingId: doc.bookingId,
          request: detailPayload,
          response: data,
          durationMs: Date.now() - t0,
        });
        const result = data?.GetBookingDetailResult || data?.BookResult || data;
        const tboStatus = (result?.HotelBookingStatus || result?.BookingStatus || "").toLowerCase();

        let newStatus: string | null = null;
        if (tboStatus === "confirmed") newStatus = "CONFIRMED";
        else if (tboStatus === "cancelled") newStatus = "CANCELLED";
        else if (tboStatus === "failed") newStatus = "FAILED";

        if (newStatus && newStatus !== doc.status) {
          await SBTHotelBooking.findByIdAndUpdate(doc._id, { status: newStatus });
          updated++;
        }
      } catch (e) {
        sbtLogger.warn("Failed to sync hotel booking", { bookingId: doc.bookingId, error: e instanceof Error ? e.message : String(e) });
      }
    }

    res.json({ ok: true, synced: pendingBookings.length, updated });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Sync failed";
    sbtLogger.error("Hotel sync all pending failed", { error: msg });
    res.status(500).json({ error: msg });
  }
});

// ─── 9b. POST /bookings/:id/sync-status ─────────────────────────────────────

router.post("/bookings/:id/sync-status", requireAuth, async (req: any, res: any) => {
  try {
    const userId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    if (!userId) return res.status(401).json({ error: "Not authenticated" });

    const doc = await SBTHotelBooking.findOne({ _id: req.params.id, userId });
    if (!doc) return res.status(404).json({ error: "Booking not found" });
    // A TEST booking has no supplier booking to sync (services/houseSbt.ts).
    if ((doc as any).testSimulated === true) return res.json({ ok: true, status: doc.status, isTest: true });

    // CANCEL_PENDING: our own cancel — settled by the TBO follow-up with its
    // refund record (services/sbtHotelTboSync.ts), never by a bare status flip.
    if (doc.status === "CONFIRMED" || doc.status === "CANCELLED" || doc.status === "CANCEL_PENDING") {
      return res.json({ ok: true, status: doc.status, updated: false });
    }

    if (!doc.bookingId) {
      return res.json({ ok: true, status: doc.status, updated: false });
    }

    // Hotel REST API authenticates via Basic Auth ONLY — no body TokenId.
    const detailPayload = {
      EndUserIp: process.env.TBO_EndUserIp || "1.1.1.1",
      BookingId: Number(doc.bookingId) || 0,
    };
    const t0 = Date.now();
    const tboRes = await fetch(
      TBO_URLS.GET_BOOKING_DETAIL,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: hotelAuthHeader(),
        },
        body: JSON.stringify(detailPayload),
      }
    );
    const data = (await tboRes.json()) as any;
    logTBOCall({
      method: "HotelGetBookingDetail",
      traceId: `hotel-status-${doc.bookingId}`,
      clientReferenceId: doc.clientReferenceId,
      bookingId: doc.bookingId,
      request: detailPayload,
      response: data,
      durationMs: Date.now() - t0,
    });
    const result = data?.GetBookingDetailResult || data?.BookResult || data;
    const tboStatus = (result?.HotelBookingStatus || result?.BookingStatus || "").toLowerCase();

    let newStatus: string = doc.status;
    if (tboStatus === "confirmed") newStatus = "CONFIRMED";
    else if (tboStatus === "cancelled") newStatus = "CANCELLED";
    else if (tboStatus === "failed") newStatus = "FAILED";

    const didUpdate = newStatus !== doc.status;
    if (didUpdate) {
      await SBTHotelBooking.findByIdAndUpdate(doc._id, { status: newStatus });
    }

    res.json({ ok: true, status: newStatus, updated: didUpdate });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Status sync failed";
    sbtLogger.error("Hotel sync status failed", { bookingId: req.params.id, error: msg });
    res.status(500).json({ error: msg });
  }
});

// ─── 9d. POST /bookings/refund-orphaned ──────────────────────────────────────
// ADMIN ONLY — one-time use for orphaned payment recovery

router.post("/bookings/refund-orphaned", requirePlatformAdmin, async (req: any, res: any) => {
  try {
    const keyId = process.env.RAZORPAY_KEY_ID;
    const keySecret = process.env.RAZORPAY_KEY_SECRET;
    if (!keyId || !keySecret) {
      return res.status(503).json({ error: "Razorpay not configured" });
    }

    const orphaned = await SBTHotelBooking.find({
      status: { $in: ["PENDING", "FAILED"] },
      bookingId: "",
      paymentId: { $ne: "" },
      isDemo: { $ne: true },
      isTest: { $ne: true },
    });

    if (orphaned.length === 0) {
      return res.json({ ok: true, refunded: [], message: "No orphaned bookings found" });
    }

    const auth = Buffer.from(`${keyId}:${keySecret}`).toString("base64");
    const refunded: { hotelName: string; amount: number; refundId: string; paymentId: string }[] = [];

    for (const doc of orphaned) {
      try {
        const refundRes = await fetch(
          `https://api.razorpay.com/v1/payments/${doc.paymentId}/refund`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Basic ${auth}`,
            },
            body: JSON.stringify({
              amount: Math.round(doc.totalFare * 100), // paise
            }),
          }
        );
        const refundData = (await refundRes.json()) as any;

        if (refundData?.id) {
          await SBTHotelBooking.findByIdAndUpdate(doc._id, {
            status: "FAILED",
            failureReason: `Booking failed. Razorpay refund initiated: ${refundData.id}`,
          });
          refunded.push({
            hotelName: doc.hotelName,
            amount: doc.totalFare,
            refundId: refundData.id,
            paymentId: doc.paymentId,
          });
          sbtLogger.info("Refund OK", { hotelName: doc.hotelName, amount: doc.totalFare, refundId: refundData.id });
        } else {
          sbtLogger.warn("Refund failed", { hotelName: doc.hotelName, response: refundData });
          await SBTHotelBooking.findByIdAndUpdate(doc._id, {
            status: "FAILED",
            failureReason: `Booking failed. Refund attempt failed: ${refundData?.error?.description || JSON.stringify(refundData)}`,
          });
        }
      } catch (e) {
        sbtLogger.error("Refund error", { hotelName: doc.hotelName, error: e instanceof Error ? e.message : String(e) });
      }
    }

    res.json({ ok: true, refunded });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Refund operation failed";
    sbtLogger.error("Hotel refund orphaned failed", { error: msg });
    res.status(500).json({ error: msg });
  }
});

// ─── 9e. POST /bookings/:id/mark-failed ──────────────────────────────────────
// ADMIN ONLY — mark a stuck pending booking as failed

// Plumtrips staff (SUPERADMIN, or signed in to HOUSE) fail a customer's stuck
// booking, which is stored on the customer's workspace — so they find it by id.
// requireAdmin also admits tenant admins; they stay inside their own workspace.
const MARK_FAILED_HOUSE_WORKSPACE_ID = "69679a7628330a58d29f2254";
function isPlumtripsStaffCaller(req: any): boolean {
  return isSuperAdmin(req) || String(req.workspaceId || req.workspaceObjectId || "") === MARK_FAILED_HOUSE_WORKSPACE_ID;
}

router.post("/bookings/:id/mark-failed", requireAdmin, async (req: any, res: any) => {
  try {
    const userId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    if (!userId) return res.status(401).json({ error: "Not authenticated" });

    const doc = isPlumtripsStaffCaller(req)
      ? await SBTHotelBooking.findById(req.params.id)
      : await scopedFindById(SBTHotelBooking, req.params.id, req.workspaceObjectId);
    if (!doc) return res.status(404).json({ error: "Booking not found" });

    if (doc.bookingId && doc.bookingId.length > 0) {
      return res.status(400).json({ error: "Booking has a confirmed BookingId — cannot mark as failed" });
    }
    if (doc.status !== "PENDING") {
      return res.status(400).json({ error: `Booking status is ${doc.status}, not PENDING` });
    }

    const reason = req.body.reason || "Booking failed after payment. No BookingId received.";
    await SBTHotelBooking.findByIdAndUpdate(doc._id, {
      status: "FAILED",
      failureReason: reason,
    });

    res.json({ ok: true, updated: true, bookingId: doc._id, newStatus: "FAILED", reason });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Mark failed operation failed";
    sbtLogger.error("Hotel mark failed error", { bookingId: req.params.id, error: msg });
    res.status(500).json({ error: msg });
  }
});

// ─── 9f. POST /admin/refresh-static-data ─────────────────────────────────────
// BUCKET-C-1: Manual trigger for static data refresh (admin only).

router.post("/admin/refresh-static-data", requirePlatformAdmin, async (_req: any, res: any) => {
  try {
    const { runStaticDataRefresh } = await import("../jobs/static-data-refresh.js");
    const result = await runStaticDataRefresh("manual");
    res.json({ ok: true, ...result });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Static data refresh failed";
    res.status(500).json({ error: msg });
  }
});

// ─── Stored hotel details (hotel search Stage 2) ─────────────────────────────
// services/hotelDetailsSync.ts. POST starts a budgeted run in the background
// and answers 202 at once (409 while the switch is off or a run is going).
// GET is read-only: switch, queue, last runs, stored size and the Atlas /
// TBO-call estimate — it works with the switch off.

router.post("/admin/hotel-details-sync", requirePlatformAdmin, async (_req: any, res: any) => {
  try {
    const r = await startHotelDetailsSyncInBackground("manual");
    if (r.started) return res.status(202).json({ ok: true, started: true });
    res.status(409).json({
      ok: false,
      started: false,
      reason: r.reason,
      error: r.reason === "off" ? "Hotel details sync is switched off (SBT_HOTEL_DETAILS_SYNC_ENABLED)" : "A hotel details run is already going",
    });
  } catch (err: unknown) {
    sbtLogger.error("Hotel details sync trigger failed", { error: err instanceof Error ? err.message : String(err) });
    res.status(500).json({ error: "Could not start the hotel details sync" });
  }
});

// Hotel areas (Stage 3): rebuild every city whose areas are due (built under
// older rules, or older than its hotels) from the hotels already stored. No
// TBO call; never at the same time as a details run (same lock). POST answers
// 202 at once (409 while a run is going); GET is read-only.
router.post("/admin/hotel-areas-rebuild", requirePlatformAdmin, async (_req: any, res: any) => {
  try {
    const r = await startAreasRebuildInBackground();
    if (r.started) return res.status(202).json({ ok: true, started: true, due: r.due });
    res.status(409).json({ ok: false, started: false, due: r.due, error: "A hotel details or areas run is already going" });
  } catch (err: unknown) {
    sbtLogger.error("Hotel areas rebuild trigger failed", { error: err instanceof Error ? err.message : String(err) });
    res.status(500).json({ error: "Could not start the hotel areas rebuild" });
  }
});

router.get("/admin/hotel-areas-rebuild", requirePlatformAdmin, async (_req: any, res: any) => {
  try {
    res.json({ ok: true, ...(await areasRebuildStatus()) });
  } catch (err: unknown) {
    sbtLogger.error("Hotel areas rebuild status failed", { error: err instanceof Error ? err.message : String(err) });
    res.status(500).json({ error: "Could not read the hotel areas rebuild status" });
  }
});

router.get("/admin/hotel-details-sync", requirePlatformAdmin, async (_req: any, res: any) => {
  try {
    res.json({ ok: true, ...(await hotelDetailsSyncStatus()) });
  } catch (err: unknown) {
    sbtLogger.error("Hotel details sync status failed", { error: err instanceof Error ? err.message : String(err) });
    res.status(500).json({ error: "Could not read the hotel details sync status" });
  }
});

// ─── Hotel refund records (ops) — Admin → Booking Refunds ────────────────────
// services/sbtHotelTboSync.ts. Plumtrips staff only (another company's
// bookings) — requirePlatformAdmin, as the flight refund routes.
// Screen: frontend pages/admin/AdminFlightRefunds.tsx (Booking Refunds).

const hotelRefundRow = (r: any, d: any) => ({
  _id: String(r._id), type: "HOTEL", unitKey: r.unitKey, kind: r.kind, label: r.label, status: r.status, source: r.source,
  detectedVia: r.detectedVia, detectedAt: r.detectedAt, supplierCharge: r.supplierCharge ?? null,
  supplierRefunded: r.supplierRefunded ?? null, refundDue: r.refundDue ?? null, credited: r.credited ?? null,
  payoutMode: r.payoutMode ?? null, creditNoteNo: r.creditNoteNo ?? null, opsNote: r.opsNote ?? null,
  confirmedBy: r.confirmedBy ?? null, confirmedByName: r.confirmedByName ?? null, confirmedAt: r.confirmedAt ?? null,
  changeRequestIds: r.changeRequestId ? [r.changeRequestId] : [],
  booking: d ? {
    _id: String(d._id), pnr: d.confirmationNo || null, tboBookingId: d.bookingId ?? null, totalFare: d.totalFare ?? null,
    paidBy: d.paymentMode === "official" ? "WALLET" : "CARD", status: d.status,
    route: [d.hotelName, d.cityName].filter(Boolean).join(", ") || null, departureTime: d.checkIn ?? null,
  } : null,
});

// GET /api/sbt/hotels/admin/hotel-refunds?view=pending|done
router.get("/admin/hotel-refunds", requirePlatformAdmin, async (req: any, res: any) => {
  try {
    const done = String(req.query.view || "pending") === "done";
    const rows = await SBTHotelRefund.find(done ? { status: { $ne: "AWAITING_SUPPLIER" } } : { status: "AWAITING_SUPPLIER" })
      .sort(done ? { confirmedAt: -1, updatedAt: -1 } : { detectedAt: 1 }).limit(200).lean();
    const ids = [...new Set(rows.map((r: any) => String(r.bookingDocId)))];
    const docs = await SBTHotelBooking.find({ _id: { $in: ids } })
      .select("confirmationNo bookingId totalFare netAmount marginAmount paymentMode checkIn status hotelName cityName rooms cancelPolicies isRefundable refundableFromTbo bookingDetailRaw cancelledAt cancellation").lean();
    const byId = new Map(docs.map((d: any) => [String(d._id), d]));
    res.json({ ok: true, refunds: rows.map((r: any) => {
      const d = byId.get(String(r.bookingDocId));
      // Pending rows: what TBO is expected to refund us (its tier at the cancel
      // time, on our net) — pre-filled as "expected — check against TBO credit note".
      const expected = r.status === "AWAITING_SUPPLIER" && d ? hotelExpectedRefund(r, d) : null;
      return { ...hotelRefundRow(r, d), expectedSupplierRefund: expected?.amount ?? null, expectedBasis: expected?.basis ?? null };
    }) });
  } catch (err: any) {
    sbtLogger.error("Hotel refund list failed", { error: err.message });
    res.status(500).json({ error: err.message });
  }
});

const readRefundAmount = (v: unknown) => (v == null || v === "" ? NaN : Number(v));

// POST /api/sbt/hotels/admin/hotel-refunds/:id/preview { supplierRefunded }
// What the customer would get — the same calculation the confirmation uses,
// with what TBO's cancellation tiers said for the check.
router.post("/admin/hotel-refunds/:id/preview", requirePlatformAdmin, async (req: any, res: any) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(String(req.params.id))) return res.status(404).json({ error: "Refund record not found" });
    const amount = readRefundAmount(req.body?.supplierRefunded);
    if (!Number.isFinite(amount) || amount < 0) return res.status(400).json({ error: "Enter the amount TBO refunded us (₹0 or more)" });
    const rec = await SBTHotelRefund.findById(req.params.id).lean();
    if (!rec) return res.status(404).json({ error: "Refund record not found" });
    const doc = await SBTHotelBooking.findById((rec as any).bookingDocId).lean();
    if (!doc) return res.status(404).json({ error: "Booking not found" });
    res.json({ ok: true, awaiting: (rec as any).status === "AWAITING_SUPPLIER", ...(await hotelRefundCalc(rec, doc, amount)) });
  } catch (err: any) {
    sbtLogger.error("Hotel refund preview failed", { refundId: req.params.id, error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// POST /api/sbt/hotels/admin/hotel-refunds/:id/confirm
// { supplierRefunded, supplierCharge?, creditNoteNo?, note? } — what TBO
// refunded us for this cancelled booking / room. Refunds the customer once
// (business wallet credit, else an ops email with the amount to pay by hand).
router.post("/admin/hotel-refunds/:id/confirm", requirePlatformAdmin, async (req: any, res: any) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(String(req.params.id))) return res.status(404).json({ error: "Refund record not found" });
    const b = req.body || {};
    const amount = readRefundAmount(b.supplierRefunded);
    if (!Number.isFinite(amount) || amount < 0) {
      return res.status(400).json({ error: "supplierRefunded (what TBO refunded us, ₹0 or more) is required" });
    }
    const actorId = String(req.user?._id ?? req.user?.id ?? req.user?.sub ?? "");
    const actorDoc = actorId && mongoose.Types.ObjectId.isValid(actorId) ? await User.findById(actorId).lean() : null;
    const actorName = personName(actorDoc ?? req.user) || String((actorDoc as any)?.email ?? req.user?.email ?? "") || "Plumtrips staff";
    const r = await confirmHotelRefund(req.params.id, {
      supplierRefunded: amount,
      ...(b.supplierCharge != null && b.supplierCharge !== "" ? { supplierCharge: Number(b.supplierCharge) } : {}),
      ...(b.creditNoteNo ? { creditNoteNo: String(b.creditNoteNo).slice(0, 100) } : {}),
      ...(b.note ? { opsNote: String(b.note) } : {}),
    }, "OPS", actorId, { name: actorName });
    if (!r.ok && !r.status) return res.status(409).json({ error: r.reason });
    const rec = await SBTHotelRefund.findById(req.params.id).lean();
    const doc = rec ? await SBTHotelBooking.findById((rec as any).bookingDocId).lean() : null;
    res.json({ ...r, refund: rec ? hotelRefundRow(rec, doc) : null });
  } catch (err: any) {
    sbtLogger.error("Hotel refund confirm failed", { refundId: req.params.id, error: err.message });
    res.status(500).json({ error: err.message });
  }
});

// ─── 10a. GET /bookings/:id/cancel-preview ──────────────────────────────────

router.get("/bookings/:id/cancel-preview", requireSBT, async (req: any, res: any) => {
  try {
    const userId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    const booking = await SBTHotelBooking.findOne({ _id: req.params.id, userId });
    if (!booking) return res.status(404).json({ error: "Booking not found" });

    // The terms that apply now, from the booking's TBO tiers and refund status —
    // the same rule as the voucher (services/sbtHotelRefund.ts). No tier covering
    // now → "as per hotel policy", never "free"; no figure is guessed.
    const terms = hotelCancelNow(booking.toObject());
    // The Plumtrips service fee is kept on a cancellation (as flights), and the
    // refund is paid once TBO confirms its refund (services/sbtHotelTboSync.ts):
    // the refund shown is net of the fee. A hold was not paid — no fee.
    const isHeld = booking.isHeld || booking.status === "HELD";
    const serviceFee = isHeld ? 0 : serviceFeeOf(booking.toObject());
    const refundAmount = terms.refundAmount == null ? null : Math.max(0, Math.round((terms.refundAmount - serviceFee) * 100) / 100);

    return res.json({
      ...terms,
      refundAmount,
      serviceFee,
      isHeld: booking.isHeld || false,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Preview failed";
    sbtLogger.error("Hotel cancel-preview error", { bookingId: req.params.id, error: msg });
    res.status(500).json({ error: msg });
  }
});

// ── Background poller for cancel status (5×5s) ──────────────────────────────

async function pollCancelStatusBackground(
  mongoId: string,
  changeRequestId: string,
  endUserIp: string,
  tboBookingId: string,
  paymentMode: string,
  workspaceId: any,
  totalFare: number,
  createdAt: Date,
): Promise<void> {
  let cancelStatus = 0;
  let statusResult: any = null;

  for (let i = 0; i < 5; i++) {
    await new Promise<void>((r) => setTimeout(r, 5000));

    try {
      // Hotel REST API authenticates via Basic Auth ONLY — the certified contract
      // sends NO body TokenId (an AIR-account TokenId is rejected as ErrorCode 6).
      const statusPayload = { BookingMode: 5, ChangeRequestId: changeRequestId, EndUserIp: endUserIp };
      const t1 = Date.now();
      const statusRes = await fetch(
        TBO_URLS.GET_CHANGE_REQUEST_STATUS,
        { method: "POST", headers: { "Content-Type": "application/json", Authorization: hotelAuthHeader() }, body: JSON.stringify(statusPayload) }
      );
      const statusData = (await statusRes.json()) as any;
      logTBOCall({
        method: "HotelGetChangeRequestStatus",
        traceId: `hotel-cancel-bg-${tboBookingId}-${i}`,
        bookingId: tboBookingId,
        request: statusPayload,
        response: statusData,
        durationMs: Date.now() - t1,
      });

      statusResult = statusData?.HotelChangeRequestStatusResult;
      cancelStatus = statusResult?.ChangeRequestStatus ?? 0;

      sbtLogger.info("[CANCEL-BG] Poll", { attempt: i + 1, cancelStatus, changeRequestId });
      if (cancelStatus === 3 || cancelStatus === 4) break;
    } catch (e: any) {
      sbtLogger.error("[CANCEL-BG] Poll error", { attempt: i + 1, error: e?.message });
    }
  }

  if (cancelStatus === 3) {
    // CANCELLED, with one refund record: refunded once, only on TBO's confirmed
    // figure — at once when TBO's reply states it (it carries RefundedAmount /
    // CancellationCharge when TBO has processed it), else when ops record what
    // TBO refunded us (services/sbtHotelTboSync.ts).
    try {
      const r = await recordPlumboxHotelCancel(mongoId, statusResult);
      sbtLogger.info("[CANCEL-BG] Booking marked CANCELLED", { mongoId, changeRequestId, recorded: r.recorded, refund: r.refund?.status ?? "AWAITING_SUPPLIER" });
    } catch (e: any) {
      sbtLogger.error("[CANCEL-BG] cancellation not recorded — the 30-min follow-up retries", { mongoId, error: e?.message });
    }
    // F23: the stored TBO snapshot still showed the booking Confirmed. Refresh
    // it (best effort, display only — never touches status or money).
    if (Number(tboBookingId) > 0) {
      try {
        const detail = await getBookingDetail([{ mode: "bookingId", bookingId: Number(tboBookingId) }], { timeoutMs: 20_000 });
        if (detail) {
          await SBTHotelBooking.updateOne({ _id: mongoId }, {
            $set: { bookingDetailRaw: detail, bookingDetailFetched: true, bookingDetailFetchedAt: new Date() },
          });
        }
      } catch (e: any) {
        sbtLogger.warn("[CANCEL-BG] TBO snapshot refresh after cancel failed (display only)", { mongoId, error: e?.message });
      }
    }
  } else if (cancelStatus === 4) {
    // Rejected — restore CONFIRMED so ops can decide
    await SBTHotelBooking.findByIdAndUpdate(mongoId, { status: "CONFIRMED" });
    sbtLogger.warn("[CANCEL-BG] Cancellation rejected by TBO — restored CONFIRMED", { mongoId, changeRequestId });
  } else {
    // Exhausted polls — leave CANCEL_PENDING for ops review
    sbtLogger.warn("[CANCEL-BG] Poll exhausted — booking remains CANCEL_PENDING", { mongoId, changeRequestId });
  }
}

// ─── 10. POST /bookings/:id/cancel ──────────────────────────────────────────

router.post("/bookings/:id/cancel", requireSBT, async (req: any, res: any) => {
  try {
    if (await maybeRouteToDemoSimulator(req, res, "hotel-cancel")) return;
    const userId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    const doc = await SBTHotelBooking.findOne({ _id: req.params.id, userId });
    if (!doc) return res.status(404).json({ error: "Booking not found" });
    if (doc.status === "CANCELLED" || doc.status === "CANCEL_PENDING") {
      const errMsg = doc.status === "CANCEL_PENDING"
        ? "Cancellation already in progress."
        : "Booking is already cancelled.";
      return res.status(409).json({ ok: false, error: errMsg, message: errMsg });
    }

    // Already cancelled at TBO (TBO portal, or with the hotel)? Then no change
    // request and nothing credited: the booking is marked cancelled outside
    // Plumbox and its refund waits for TBO's confirmation
    // (services/sbtHotelTboSync.ts). A room cancelled there stops the online
    // cancel of the rest — ops handle it. TBO error → cancel as usual.
    const guardResult = await tboHotelCancelGuard(doc.toObject());
    if (guardResult.proceed === false) {
      const guard = guardResult as Extract<typeof guardResult, { proceed: false }>;
      const fresh = await SBTHotelBooking.findById(doc._id).lean();
      if (guard.state === "FULL") {
        return res.json({ ok: true, alreadyCancelled: true, message: ALREADY_CANCELLED_TEXT, booking: customerHotelBooking(fresh ?? doc) });
      }
      return res.status(409).json({ ok: false, error: guard.message, message: guard.message, code: "PARTLY_CANCELLED_WITH_HOTEL", booking: customerHotelBooking(fresh ?? doc) });
    }

    const numericBookingId = Number(doc.bookingId);
    const endUserIp = process.env.TBO_EndUserIp || "1.1.1.1";

    // ── Step 1: SendChangeRequest ──
    // Hotel REST API authenticates via Basic Auth ONLY — the certified contract
    // sends NO body TokenId (an AIR-account TokenId is rejected as ErrorCode 6).
    const changeReqPayload = {
      BookingMode: 5,
      RequestType: 4,
      Remarks: "Cancelled by user",
      BookingId: numericBookingId,
      EndUserIp: endUserIp,
    };
    const t0 = Date.now();
    assertSupplierWriteAllowed("hotelSendChangeRequest"); // services/houseSbt.ts
    const changeRes = await fetch(
      TBO_URLS.SEND_CHANGE_REQUEST,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: hotelAuthHeader() },
        body: JSON.stringify(changeReqPayload),
      }
    );
    const rawText = await changeRes.text();
    let changeData: any;
    try { changeData = JSON.parse(rawText); }
    catch { throw new Error(`TBO SendChangeRequest returned non-JSON: ${rawText.substring(0, 200)}`); }
    logTBOCall({
      method: "HotelSendChangeRequest",
      traceId: `hotel-cancel-${doc.bookingId}`,
      clientReferenceId: doc.clientReferenceId,
      bookingId: doc.bookingId,
      request: changeReqPayload,
      response: changeData,
      durationMs: Date.now() - t0,
    });

    const changeResult = changeData?.HotelChangeRequestResult;
    if (!changeResult || changeResult.ResponseStatus !== 1) {
      throw new Error(`TBO cancel failed: ${changeResult?.Error?.ErrorMessage || "Unknown error"}`);
    }

    const changeRequestId: string = changeResult.ChangeRequestId;
    const initialStatus: number = changeResult.ChangeRequestStatus;

    // ── Step 2: Async background poll 5×5s ──────────────────────────────────
    // Mark CANCEL_PENDING immediately and respond to client.
    doc.status = "CANCEL_PENDING";
    doc.changeRequestId = changeRequestId;
    await doc.save();

    // Background: poll 5×5s — updates DB when TBO confirms/rejects.
    setImmediate(() => {
      pollCancelStatusBackground(
        String(doc._id),
        changeRequestId,
        endUserIp,
        doc.bookingId,
        (doc as any).paymentMode || "personal",
        (doc as any).workspaceId,
        (doc as any).totalFare || 0,
        doc.createdAt,
      ).catch((e: any) =>
        sbtLogger.error("[CANCEL-BG] Unhandled poller error", { bookingId: doc.bookingId, error: e?.message })
      );
    });

    sbtLogger.info("Hotel cancellation initiated (async)", {
      module: "sbt",
      bookingId: doc.bookingId,
      changeRequestId,
      initialStatus,
      userId,
    });

    return res.status(202).json({
      ok: true,
      pending: true,
      message: "Cancellation is being processed",
      changeRequestId,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Cancellation failed";
    sbtLogger.error("Hotel cancel failed", { bookingId: req.params.id, error: msg });
    res.status(500).json({ error: msg });
  }
});

// ─── 10a. GET /bookings/:id/status ──────────────────────────────────────────
// Item 2: Frontend polls this after async cancel to learn final status.

router.get("/bookings/:id/status", requireSBT, async (req: any, res: any) => {
  try {
    const userId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    const doc = await SBTHotelBooking.findOne({ _id: req.params.id, userId }, "status changeRequestId cancellationCharge refundedAmount").lean();
    if (!doc) return res.status(404).json({ error: "Booking not found" });
    return res.json({ status: doc.status, changeRequestId: doc.changeRequestId ?? null, cancellationCharge: doc.cancellationCharge ?? 0, refundedAmount: doc.refundedAmount ?? 0 });
  } catch (err: unknown) {
    res.status(500).json({ error: "Status fetch failed" });
  }
});

// ─── 10b. POST /bookings/:id/close ───────────────────────────────────────────
// Item 5: User-driven soft-delete of FAILED bookings (status → CLOSED).

router.post("/bookings/:id/close", requireSBT, async (req: any, res: any) => {
  try {
    const userId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    const doc = await SBTHotelBooking.findOne({ _id: req.params.id, userId });
    if (!doc) return res.status(404).json({ error: "Booking not found" });
    if (doc.status !== "FAILED") return res.status(400).json({ error: "Only FAILED bookings can be closed" });
    doc.status = "CLOSED";
    (doc as any).closedAt = new Date();
    await doc.save();
    sbtLogger.info("Hotel booking closed by user", { bookingId: doc._id, userId });
    return res.json({ ok: true });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Close failed";
    res.status(500).json({ error: msg });
  }
});

// ─── 10c. GET /bookings/:id/voucher-summary ──────────────────────────────────
// Item 7: Voucher display page fetches this by MongoDB _id.

// Email the e-ticket / voucher again (booking emails plan §7.5): RESEND to the
// recipients in the company's settings, no free-text TO. The booker, the
// company's Workspace Leader, or HOUSE desk staff (services/bookingEmails/sbtResend.ts).
router.get("/bookings/:id/ticket-email", requireSBT, sbtResendPreviewHandler("SBT_HOTEL"));
router.post("/bookings/:id/ticket-email", requireSBT, sbtResendHandler("SBT_HOTEL"));

router.get("/bookings/:id/voucher-summary", requireAuth, async (req: any, res: any) => {
  try {
    const userId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    const booking = await SBTHotelBooking.findOne({ _id: req.params.id, userId }).lean();
    if (!booking) return res.status(404).json({ error: "Booking not found" });

    const summary = extractVoucherSummary(booking.tboVoucherData);
    return res.json({
      ok: true,
      booking: {
        _id: booking._id,
        hotelName: booking.hotelName,
        cityName: booking.cityName,
        checkIn: booking.checkIn,
        checkOut: booking.checkOut,
        guests: booking.guests,
        rooms: booking.rooms,
        roomName: booking.roomName,
        mealType: booking.mealType,
        totalFare: booking.totalFare,
        displayAmount: booking.displayAmount,
        currency: booking.currency,
        isRefundable: hotelBookingRefundable(booking),
        cancelPolicies: policiesWithoutAmounts(booking.cancelPolicies, Number(booking.netAmount) || Number(booking.totalFare) || 0),
        status: booking.status,
        paymentStatus: booking.paymentStatus,
        confirmationNo: booking.confirmationNo,
        bookingRefNo: booking.bookingRefNo,
        bookingId: booking.bookingId,
        isVouchered: booking.isVouchered,
        voucherStatus: booking.voucherStatus,
        bookedAt: booking.bookedAt,
        bookingDetailRaw: stripHotelCost(booking.bookingDetailRaw ?? null),
        // Reconciliation gate (see voucher-premature-display audit 2026-05-13).
        statusCheckDone: !!(booking as any).statusCheckDone,
        bookingDetailFetched: !!(booking as any).bookingDetailFetched,
        // TEST booking (services/houseSbt.ts) — the voucher carries a TEST banner.
        testSimulated: (booking as any).testSimulated === true,
      },
      voucherSummary: summary,
    });
  } catch (err: unknown) {
    res.status(500).json({ error: "Voucher summary fetch failed" });
  }
});

// ─── 10d. GET /images?hotelCodes=xxx,yyy ────────────────────────────────────

router.get("/images", requireAuth, async (req: any, res: any) => {
  try {
    const hotelCodes = (req.query.hotelCodes as string) || "";
    if (!hotelCodes) return res.status(400).json({ error: "hotelCodes required" });

    // Split, dedupe, limit to 20 codes
    const codes = [...new Set(hotelCodes.split(",").map((c: string) => c.trim()).filter(Boolean))].slice(0, 20);

    const imageMap = await fetchHotelImages(codes);

    res.json({ ok: true, images: imageMap });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Image fetch failed";
    // Never error on image fetch — return empty map
    res.json({ ok: true, images: {} });
  }
});

// ─── 10b. GET /details?hotelCodes=xxx,yyy ────────────────────────────────────

router.get("/details", requireAuth, async (req: any, res: any) => {
  try {
    if (process.env.TBO_ENV === "mock") {
      return res.json({
        success: true,
        hotel: MOCK_HOTEL_RESULTS[0],
        source: "mock",
      });
    }

    const hotelCodes = (req.query.hotelCodes as string) || "";
    if (!hotelCodes) return res.status(400).json({ error: "hotelCodes required" });

    const data = await fetchHotelDetails(hotelCodes);
    res.json(data);
    // Stage 2 on-demand fill: keep this hotel's static content if it is not
    // stored yet. Uses the reply just sent (no extra TBO call), after the
    // response, switch-gated, never throws.
    void rememberHotelDetails(data?.HotelDetails || data?.Hotels || []);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Hotel details failed";
    sbtLogger.error("Hotel details failed", { error: msg });
    res.status(500).json({ error: msg });
  }
});

// ─── 10c. POST /rooms ────────────────────────────────────────────────────────

router.post("/rooms", requireAuth, requireSBT, requireHotelAccess, async (req: any, res: any) => {
  try {
    const {
      hotelCode,
      checkIn,
      checkOut,
      Rooms: roomsArray,
      adults = 1,
      children = 0,
      childrenAges = null,
      rooms = 1,
      guestNationality = "IN",
      countryCode = "IN",
    } = req.body;

    if (!hotelCode || !checkIn || !checkOut) {
      return res.status(400).json({ error: "hotelCode, checkIn, checkOut required" });
    }

    const paxRooms: Array<{ Adults: number; Children: number; ChildrenAges: number[] | null }> =
      Array.isArray(roomsArray) && roomsArray.length > 0
        ? roomsArray.map((r: any) => ({
            Adults: r.Adults ?? r.adults ?? 1,
            Children: r.Children ?? r.children ?? 0,
            ChildrenAges: r.ChildrenAges ?? r.childrenAges ?? null,
          }))
        : Array.from({ length: rooms }, () => ({
            Adults: adults,
            Children: children,
            ChildrenAges: childrenAges,
          }));

    const paxError = validatePaxRooms(paxRooms);
    if (paxError) {
      return res.status(400).json({ error: paxError });
    }

    const tboPayload = {
      CheckIn: checkIn,
      CheckOut: checkOut,
      HotelCodes: String(hotelCode),
      GuestNationality: guestNationality,
      PaxRooms: paxRooms,
      ResponseTime: 23,
      IsDetailedResponse: true,
      Filters: { Refundable: false, NoOfRooms: 0, MealType: "All" },
    };

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);

    let data: any;
    try {
      const t0 = Date.now();
      const tboRes = await fetch(TBO_URLS.SEARCH, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: hotelAuthHeader(),
        },
        body: JSON.stringify(tboPayload),
        signal: controller.signal,
      });
      data = await tboRes.json();
      logTBOCall({
        method: "HotelRooms",
        traceId: `hotel-rooms-${hotelCode}`,
        request: tboPayload,
        response: data,
        durationMs: Date.now() - t0,
      });
    } finally {
      clearTimeout(timeout);
    }

    const results: any[] = data?.HotelResult || data?.HotelSearchResult?.HotelResults || [];
    const match = results.find(
      (h: any) => String(h.HotelCode) === String(hotelCode)
    );

    if (!match || !match.Rooms?.length) {
      return res.status(404).json({ error: "No rooms found for the selected hotel and dates" });
    }

    // Register BookingCodes so /prebook + /book pass the 40-min session-age
    // gate. The /search route already does this for the city-wide flow; we
    // mirror it here so concierge handoff (skips SBT /search) still works.
    // Margin (RSP-floor aware), same as /search: the workspace's percent,
    // domestic or international from the server's hotel data (the body's
    // countryCode is ignored). /rooms is the concierge-handoff path (skips SBT
    // /search): rooms from the same allow-list, selling only.
    const roomsIntl = await bookingCodeIsInternational("", hotelCode);
    const roomsTs = Date.now();
    await recordHotelSearch(new Date(roomsTs), (match.Rooms as any[])
      .filter((r: any) => r?.BookingCode)
      .map((r: any) => ({ bookingCode: r.BookingCode, international: roomsIntl })));
    const roomsMargin = await resolveMargin(req.workspaceObjectId, "hotel", roomsIntl);
    res.json({ ok: true, rooms: (match.Rooms as any[]).map((room: any) => customerRoom(room, roomsMargin.pct)) });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Room fetch failed";
    sbtLogger.error("Hotel rooms fetch failed", { error: msg });
    res.status(500).json({ error: msg });
  }
});

// ─── 11. POST /bookings/:id/request-date-change ─────────────────────────────

router.post("/bookings/:id/request-date-change", requireSBT, async (req: any, res: any) => {
  try {
    const userId = req.user?._id ?? req.user?.id ?? req.user?.sub;
    const doc = await SBTHotelBooking.findOne({ _id: req.params.id, userId });
    if (!doc) return res.status(404).json({ error: "Booking not found" });
    // A date change emails the Travel Desk: never for a TEST booking (services/houseSbt.ts).
    if ((doc as any).testSimulated === true) {
      return res.status(409).json({ error: "Date changes are not available for test bookings.", code: "TEST_BOOKING_NO_DATE_CHANGE" });
    }

    const { newCheckIn, newCheckOut, remarks } = req.body;

    if (!newCheckIn || !/^\d{4}-\d{2}-\d{2}$/.test(String(newCheckIn))) {
      return res.status(400).json({ error: "New check-in date is required (YYYY-MM-DD)." });
    }
    if (!newCheckOut || !/^\d{4}-\d{2}-\d{2}$/.test(String(newCheckOut))) {
      return res.status(400).json({ error: "New check-out date is required (YYYY-MM-DD)." });
    }
    const todayMidnight = new Date();
    todayMidnight.setHours(0, 0, 0, 0);
    if (new Date(newCheckIn) < todayMidnight) {
      return res.status(400).json({ error: "New check-in date must be in the future." });
    }
    if (new Date(newCheckOut) <= new Date(newCheckIn)) {
      return res.status(400).json({ error: "New check-out date must be after the new check-in date." });
    }
    if (!["CONFIRMED", "HELD"].includes(doc.status)) {
      return res.status(400).json({ error: "Date change requests can only be made for confirmed or held bookings." });
    }

    const cleanRemarks = typeof remarks === "string" ? remarks.slice(0, 500).trim() : "";

    const firstGuest = doc.guests?.[0];
    const guestName = firstGuest
      ? (`${firstGuest.FirstName || ""} ${firstGuest.LastName || ""}`).trim() || "Guest"
      : "Guest";

    try {
      const settings = await getCompanySettings();
      const ccList: string[] = settings.accountManagerEmail ? [settings.accountManagerEmail] : [];
      await sendMail({
        template: "sbt.hotel.date-change-request",
        to: settings.opsEmail,
        ...(ccList.length ? { cc: ccList } : {}),
        from: settings.supportEmail,
        subject: `Hotel Date Change Request — ${doc.hotelName} — ${doc.checkIn} → ${doc.checkOut}`,
        kind: "REQUESTS",
        html: `
<div style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:24px">
  <h2 style="color:#00477f;margin-bottom:4px">Hotel Date Change Request</h2>
  <p style="color:#64748b;margin-top:0">A guest has requested a date change for their hotel booking.</p>
  <table style="width:100%;border-collapse:collapse;margin-top:16px;font-size:14px">
    <tr><td style="padding:8px 12px;background:#f8fafc;font-weight:600;width:42%">Hotel</td><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0">${doc.hotelName}</td></tr>
    <tr><td style="padding:8px 12px;background:#f8fafc;font-weight:600">Current Check-in</td><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0">${doc.checkIn}</td></tr>
    <tr><td style="padding:8px 12px;background:#f8fafc;font-weight:600">Current Check-out</td><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0">${doc.checkOut}</td></tr>
    <tr><td style="padding:8px 12px;background:#fffbeb;font-weight:700;color:#92400e">Requested Check-in</td><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;font-weight:700;color:#92400e">${newCheckIn}</td></tr>
    <tr><td style="padding:8px 12px;background:#fffbeb;font-weight:700;color:#92400e">Requested Check-out</td><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;font-weight:700;color:#92400e">${newCheckOut}</td></tr>
    <tr><td style="padding:8px 12px;background:#f8fafc;font-weight:600">Room Type</td><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0">${doc.roomName || "—"}</td></tr>
    <tr><td style="padding:8px 12px;background:#f8fafc;font-weight:600">Guest Name</td><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0">${guestName}</td></tr>
    <tr><td style="padding:8px 12px;background:#f8fafc;font-weight:600">Confirmation No</td><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0">${doc.confirmationNo || "—"}</td></tr>
    <tr><td style="padding:8px 12px;background:#f8fafc;font-weight:600">Booking ID</td><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0">${doc.bookingId || "—"}</td></tr>
    <tr><td style="padding:8px 12px;background:#f8fafc;font-weight:600">MongoDB ID</td><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0">${String(doc._id)}</td></tr>
    <tr><td style="padding:8px 12px;background:#f8fafc;font-weight:600">Total Fare</td><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0">₹${doc.totalFare?.toLocaleString("en-IN") ?? "—"}</td></tr>
    ${cleanRemarks ? `<tr><td style="padding:8px 12px;background:#f8fafc;font-weight:600">Remarks</td><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0">${cleanRemarks}</td></tr>` : ""}
  </table>
  <p style="margin-top:20px;padding:12px 16px;background:#f0fdf4;border-left:4px solid #16a34a;color:#15803d;font-weight:600">
    Please process this date change request.
  </p>
</div>`,
      });
    } catch (mailErr) {
      sbtLogger.error("Hotel date-change email failed", {
        bookingId: doc._id,
        error: mailErr instanceof Error ? mailErr.message : String(mailErr),
      });
    }

    doc.changeRequests = doc.changeRequests || [];
    doc.changeRequests.push({
      requestType: "date-change",
      requestedCheckIn: newCheckIn,
      requestedCheckOut: newCheckOut,
      remarks: cleanRemarks,
      status: "submitted",
      raisedAt: new Date(),
    });
    await doc.save();

    // Dual-write to ManualDateChangeRequest for ops dashboard
    try {
      const requestorUser = await User.findById(userId).select("email").lean() as any;
      await ManualDateChangeRequest.create({
        bookingId: doc.bookingId || "",
        mongoBookingId: String(doc._id),
        hotelName: doc.hotelName || "",
        originalCheckIn: doc.checkIn || "",
        originalCheckOut: doc.checkOut || "",
        requestedNewCheckIn: newCheckIn,
        requestedNewCheckOut: newCheckOut,
        customerNotes: cleanRemarks,
        guestName,
        guestEmail: requestorUser?.email || "",
        workspaceId: doc.workspaceId,
        userId,
        status: "REQUESTED",
        opsNotes: "",
      });
    } catch (dcrErr) {
      sbtLogger.warn("ManualDateChangeRequest dual-write failed", {
        bookingId: doc._id,
        error: dcrErr instanceof Error ? dcrErr.message : String(dcrErr),
      });
    }

    return res.json({
      ok: true,
      message: "Date change request submitted. Our team will contact you within 4 business hours.",
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Request failed";
    sbtLogger.error("Hotel date-change request failed", { bookingId: req.params.id, error: msg });
    return res.status(502).json({ error: "Could not submit the date change request. Please try again." });
  }
});

// ─── 12. GET /admin/date-change-requests ─────────────────────────────────────

function resolvedByName(stored: any, names: Map<string, string>): string {
  const v = String(stored || "").trim();
  if (!v) return "";
  const byLookup = names.get(v.toLowerCase()) || names.get(v);
  if (byLookup) return byLookup;
  if (v.includes("@") || v.toLowerCase() === "ops" || isRawId(v)) return TRAVEL_DESK_NAME;
  return v;
}

router.get("/admin/date-change-requests", requirePlatformAdmin, async (req: any, res: any) => {
  try {
    const { status, bookingId, from, to, page = "1", limit = "50" } = req.query as Record<string, string>;
    const filter: Record<string, any> = {};
    if (status && status !== "ALL") filter.status = status;
    if (bookingId) filter.$or = [
      { bookingId: { $regex: bookingId, $options: "i" } },
      { mongoBookingId: { $regex: bookingId, $options: "i" } },
    ];
    if (from || to) {
      filter.createdAt = {};
      if (from) filter.createdAt.$gte = new Date(from);
      if (to) filter.createdAt.$lte = new Date(to + "T23:59:59.999Z");
    }
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const pageSize = Math.min(100, parseInt(limit, 10) || 50);
    const skip = (pageNum - 1) * pageSize;

    const [requests, total] = await Promise.all([
      ManualDateChangeRequest.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(pageSize)
        .lean(),
      ManualDateChangeRequest.countDocuments(filter),
    ]);

    // "Resolved by" as a profile name: older rows stored a name, an email or
    // "ops"; an email resolves to the person, anything else unknown is the desk.
    const resolverNames = await userNames((requests as any[]).map((r) => r.resolvedBy));
    const shown = (requests as any[]).map((r) => ({ ...r, resolvedByName: resolvedByName(r.resolvedBy, resolverNames) }));

    return res.json({ ok: true, requests: shown, total, page: pageNum, limit: pageSize });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Fetch failed";
    sbtLogger.error("Admin date-change-requests list failed", { error: msg });
    return res.status(500).json({ error: msg });
  }
});

// ─── 13. POST /admin/date-change-requests/:id/update ─────────────────────────

router.post("/admin/date-change-requests/:id/update", requirePlatformAdmin, async (req: any, res: any) => {
  try {
    const dcr = await ManualDateChangeRequest.findById(req.params.id);
    if (!dcr) return res.status(404).json({ error: "Request not found" });

    const { status, opsNotes } = req.body;
    const VALID_STATUSES = ["REQUESTED", "IN_DISCUSSION", "APPROVED", "DENIED", "RESOLVED"];
    if (status && !VALID_STATUSES.includes(status)) {
      return res.status(400).json({ error: `Invalid status. Must be one of: ${VALID_STATUSES.join(", ")}` });
    }

    const prevStatus = dcr.status;
    if (status) dcr.status = status;
    if (typeof opsNotes === "string") dcr.opsNotes = opsNotes.slice(0, 2000).trim();
    if (status === "RESOLVED" || status === "APPROVED" || status === "DENIED") {
      // The resolver's profile name (services/actorNames.ts); the desk if unknown.
      const me = String(req.user?.sub || req.user?._id || req.user?.id || "");
      dcr.resolvedBy = (await userNames([me])).get(me) || TRAVEL_DESK_NAME;
      dcr.resolvedAt = new Date();
    }
    await dcr.save();

    // Email customer on status change
    if (status && status !== prevStatus && dcr.guestEmail) {
      const statusLabel: Record<string, string> = {
        IN_DISCUSSION: "In Discussion",
        APPROVED: "Approved",
        DENIED: "Denied",
        RESOLVED: "Resolved",
      };
      const label = statusLabel[status];
      if (label) {
        const settings = await getCompanySettings();
        await sendMail({
          template: "sbt.hotel.date-change-status",
          to: dcr.guestEmail,
          from: settings.supportEmail,
          subject: `Hotel Date Change Request — Status: ${label}`,
          kind: "REQUESTS",
          html: `
<div style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:24px">
  <h2 style="color:#00477f;margin-bottom:4px">Date Change Request Update</h2>
  <p style="color:#64748b;margin-top:0">Your date change request has been updated.</p>
  <table style="width:100%;border-collapse:collapse;margin-top:16px;font-size:14px">
    <tr><td style="padding:8px 12px;background:#f8fafc;font-weight:600;width:42%">Hotel</td><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0">${dcr.hotelName}</td></tr>
    <tr><td style="padding:8px 12px;background:#f8fafc;font-weight:600">Requested Check-in</td><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0">${dcr.requestedNewCheckIn}</td></tr>
    <tr><td style="padding:8px 12px;background:#f8fafc;font-weight:600">Requested Check-out</td><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0">${dcr.requestedNewCheckOut}</td></tr>
    <tr><td style="padding:8px 12px;background:#fffbeb;font-weight:700;color:#92400e">New Status</td><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0;font-weight:700;color:#92400e">${label}</td></tr>
    ${dcr.opsNotes ? `<tr><td style="padding:8px 12px;background:#f8fafc;font-weight:600">Notes from ops</td><td style="padding:8px 12px;border-bottom:1px solid #e2e8f0">${dcr.opsNotes}</td></tr>` : ""}
  </table>
  <p style="margin-top:20px;color:#64748b;font-size:13px">
    If you have questions, please contact our support team.
  </p>
</div>`,
        }).catch((e: any) => {
          sbtLogger.warn("Date change status email failed", { id: dcr._id, error: e?.message });
        });
      }
    }

    return res.json({ ok: true, request: dcr.toJSON() });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Update failed";
    sbtLogger.error("Admin date-change-request update failed", { id: req.params.id, error: msg });
    return res.status(500).json({ error: msg });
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
  hotelBook: routeHandler("/book", "post"),
  hotelVoucher: routeHandler("/bookings/:id/generate-voucher", "post"),
  hotelSave: routeHandler("/bookings/save", "post"),
});

export default router;
