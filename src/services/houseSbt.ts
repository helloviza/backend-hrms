// apps/backend/src/services/houseSbt.ts
//
// Travelbox (SBT) for Plumtrips (HOUSE) staff.
//
// 1. AUTOMATIC ACCESS. Travelbox for HOUSE staff is COMPUTED, never stored:
//    a HOUSE member (isHouseSbtMemberDoc) gets SBT in /auth/me and in the
//    /sbt/* guards whatever their level template, User.sbtEnabled or
//    permission row says — so new staff have it at once and no level change,
//    Apply Template or revoke → re-grant can take it away. Membership comes
//    from the stored + resolved workspace, never the email domain: a
//    customer account (even an @plumtrips.com demo login, even one whose
//    stale User.workspaceId still points at HOUSE) never qualifies.
//    Customer workspaces keep their stored sbtEnabled exactly as before.
//
// 2. TEST mode BY DEFAULT. A HOUSE member's OWN HOUSE booking made through
//    /checkout is a TEST booking unless they hold the Access Console
//    permission "sbtRealBookings" (UserPermission.modules, HOUSE rows only,
//    NONE in every level template): the supplier's book / ticket is
//    simulated (utils/testSimulator.ts), no wallet or card is charged, and
//    the booking is stored with isTest + testSimulated.
//
//    Decided ONLY on the server, ONLY from the booking context:
//      - the checkout is for the HOUSE workspace (the caller's active one),
//      - it books no approval request (sbtRequestId),
//      - the booker holds no sbtRealBookings permission (read fresh),
//      - and it is not a Demo Platform user (they have their own simulator).
//    Everything else is REAL whoever the user is: a checkout for a customer
//    workspace, a request booking, the admin-queue / direct book-ticket
//    routes. Nothing the browser sends can make a booking a test one.
//
//    Afterwards a booking's own testSimulated decides: cancel / reissue /
//    release / voucher of a test booking are simulated; of a real booking,
//    always real.
//
// 3. Safety net. While a test checkout is being fulfilled, an
//    AsyncLocalStorage context is set; the TBO write calls refuse to run in
//    it (assertSupplierWriteAllowed). It never looks at the user alone.

import { AsyncLocalStorage } from "node:async_hooks";
import mongoose from "mongoose";
import User from "../models/User.js";
import { UserPermission } from "../models/UserPermission.js";
import { HOUSE_WORKSPACE_ID } from "../middleware/requirePlatformAdmin.js";
import { isExternalAccount } from "../middleware/requireBillingStaff.js";
import { sbtLogger } from "../utils/logger.js";

type AnyObj = Record<string, any>;

export { HOUSE_WORKSPACE_ID };

export const isHouseWorkspaceId = (id: unknown): boolean => !!id && String(id) === HOUSE_WORKSPACE_ID;

/** The Access Console key for real (non-test) HOUSE self-bookings. */
export const REAL_BOOKINGS_KEY = "sbtRealBookings";

/* ───────────────────────── 1. HOUSE membership (computed SBT) ───────────────────────── */

/**
 * Rule A. Is this stored User a HOUSE member, given the workspace the session
 * resolved to? Pure. Every condition is a stored / resolved fact:
 *   - the session's resolved workspace is HOUSE (a second company is not),
 *   - the User's own workspaceId is HOUSE (no email-domain fallback),
 *   - not a customer / vendor account (customerId / businessId / vendorId,
 *     or a CUSTOMER / BUSINESS / VENDOR marker) — so a promoted customer whose stale
 *     workspaceId still says HOUSE stays out,
 *   - not a Demo Platform user.
 */
export function isHouseSbtMemberDoc(userDoc: AnyObj | null | undefined, resolvedWorkspaceId: unknown): boolean {
  if (!userDoc) return false;
  if (!isHouseWorkspaceId(resolvedWorkspaceId)) return false;
  if (!isHouseWorkspaceId(userDoc.workspaceId)) return false;
  if (userDoc.customerId || userDoc.businessId || userDoc.vendorId) return false;
  if (userDoc.isDemoUser === true) return false;
  // CUSTOMER / BUSINESS / VENDOR … markers. Not REQUESTER / APPROVER: HOUSE
  // staff carry those for approval flows (middleware/requireBillingStaff.ts).
  if (isExternalAccount(userDoc)) return false;
  return true;
}

const MEMBER_SELECT = "workspaceId customerId businessId vendorId isDemoUser roles role userType accountType";

/**
 * Rule A for a request (the /sbt/* guards). Must run after requireAuth +
 * requireWorkspace: req.workspaceObjectId is the resolved session workspace.
 * The User is read fresh — never the token or the body. Memoised per request.
 */
export async function isHouseSbtMember(req: AnyObj): Promise<boolean> {
  if (req._houseSbtMember !== undefined) return req._houseSbtMember;
  const decide = async (): Promise<boolean> => {
    const user = req.user || {};
    if (user._demoImpersonation || user.isDemoUser === true) return false;
    if (user.customerMemberRole || isExternalAccount(user)) return false;
    if (!isHouseWorkspaceId(req.workspaceObjectId)) return false;
    const id = String(user._id ?? user.id ?? user.sub ?? "");
    if (!mongoose.Types.ObjectId.isValid(id)) return false;
    const doc = (await User.findById(id).select(MEMBER_SELECT).lean()) as AnyObj | null;
    return isHouseSbtMemberDoc(doc, req.workspaceObjectId);
  };
  req._houseSbtMember = await decide().catch(() => false);
  return req._houseSbtMember;
}

/** Rule C. Does this user hold the HOUSE "SBT real bookings" permission? Read fresh. */
export async function holdsRealBookings(userId: unknown): Promise<boolean> {
  const id = String(userId ?? "");
  if (!id) return false;
  const row = (await UserPermission.findOne({ userId: id }).select(`workspaceId status modules.${REAL_BOOKINGS_KEY}`).lean()) as AnyObj | null;
  if (!row || row.status !== "active" || !isHouseWorkspaceId(row.workspaceId)) return false;
  const access = String(row.modules?.[REAL_BOOKINGS_KEY]?.access || "NONE").toUpperCase();
  return access !== "NONE";
}

/**
 * The session fields for a HOUSE member (/auth/me + login): Travelbox on, and
 * the TEST banner hint unless they hold real bookings. null for everyone else,
 * whose stored sbtEnabled stands. Display only — bookings are decided per
 * request by isHouseSbtMember / isHouseTestCheckout.
 */
export async function houseSbtSessionFields(
  userDoc: AnyObj | null | undefined,
  resolvedWorkspaceId: unknown,
): Promise<{ sbtEnabled: true; houseSbt: true; sbtTestMode: boolean } | null> {
  if (!isHouseSbtMemberDoc(userDoc, resolvedWorkspaceId)) return null;
  const real = await holdsRealBookings(userDoc!._id).catch(() => false);
  return { sbtEnabled: true, houseSbt: true, sbtTestMode: !real };
}

/* ───────────────────────── 2. test context ───────────────────────── */

/**
 * Is this /checkout a TEST booking? Server-side facts only: the caller's
 * resolved workspace, the request id the checkout would book, and the
 * booker's sbtRealBookings permission (read fresh, never from the token or
 * the body).
 */
export async function isHouseTestCheckout(req: AnyObj, opts: { requestId?: unknown } = {}): Promise<boolean> {
  const user = req.user || {};
  if (user.isDemoUser === true || user._demoImpersonation) return false;
  if (!isHouseWorkspaceId(req.workspaceObjectId)) return false; // a customer's booking — always real
  if (opts.requestId != null && String(opts.requestId) !== "") return false; // an approval request — always real
  const id = String(user._id ?? user.id ?? user.sub ?? "");
  if (!mongoose.Types.ObjectId.isValid(id)) return false;
  return !(await holdsRealBookings(id));
}

/* ───────────────────────── 3. safety net ───────────────────────── */

const testContext = new AsyncLocalStorage<{ paymentRowId: string }>();

/** Run `fn` as a test booking's fulfilment: supplier writes are refused inside it. */
export function runInTestContext<T>(paymentRowId: string, fn: () => Promise<T>): Promise<T> {
  return testContext.run({ paymentRowId }, fn);
}

export function inTestContext(): boolean {
  return testContext.getStore() != null;
}

export class TestModeSupplierBlocked extends Error {
  code = "TEST_MODE_SUPPLIER_BLOCKED";
  constructor(op: string) {
    super(`Test booking: the supplier call "${op}" was blocked`);
  }
}

/** Called by every TBO book / ticket / cancel / reissue / release / voucher
 *  call. Refuses only inside a test booking's context. */
export function assertSupplierWriteAllowed(op: string): void {
  const ctx = testContext.getStore();
  if (!ctx) return;
  sbtLogger.error("[house-sbt] supplier write BLOCKED in a test booking", { op, paymentRowId: ctx.paymentRowId });
  throw new TestModeSupplierBlocked(op);
}

export const TEST_PNR_PREFIX = "TEST-";

/** Booking-history filter: no internal test data, except the caller's own
 *  TEST-mode bookings (shown with a TEST badge). */
export function ownTestBookingsClause(userId: unknown): AnyObj {
  const id = String(userId ?? "");
  const own = mongoose.Types.ObjectId.isValid(id) ? new mongoose.Types.ObjectId(id) : id;
  return { $or: [{ isTest: { $ne: true } }, { testSimulated: true, userId: own }] };
}
