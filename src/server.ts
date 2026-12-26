// apps/backend/src/server.ts
// ⚠️ MUST be the first import: back-fills process.env from the APP_SECRETS
// bundle (and loads .env) BEFORE config/env.ts or any route reads SMTP_*/
// GOOGLE_PLACES_API_KEY/PIXABAY_API_KEY at module-load time. Redundant with
// config/env.ts now also importing this as ITS first line (2026-08-04) —
// kept here anyway for the handful of places that read a secret straight
// off `process.env` instead of through `env` (routes/places.ts, utils/
// mailer.ts, etc.). ES modules cache by resolved path, so this doesn't
// double-run the unpack. See bootstrap/loadSecrets.ts's header.
import "./bootstrap/loadSecrets.js";

import express from "express";
// Boot-warm only — see the call inside the app.listen callback. The module is
// already on the boot path via routes/manualBookings.ts → services/
// location.service.ts, so importing it here adds nothing new to load, and its
// self-execution guard (isMainModule) is false under `node dist/server.js`.
import { ensureGeoipDatabase, startGeoipRefresh } from "./services/geoipProvision.js";
import cookieParser from "cookie-parser";
import { requestLogger } from "./utils/requestLogger.js";
import compression from "compression";
import path from "path";
import { fileURLToPath } from "url";
import { randomUUID } from "crypto";
import logger from "./utils/logger.js";

import { connectDb } from "./config/db.js";
import { corsMiddleware } from "./config/cors.js";
import { helmetMiddleware } from "./config/helmet.js";
import { errorHandler } from "./middleware/error.js";
import { requireWorkspace } from "./middleware/requireWorkspace.js";
import { blockTravelForSaas } from "./middleware/blockTravelForSaas.js";
import { requireAuth } from "./middleware/auth.js";
import { requireFeature } from "./middleware/requireFeature.js";
import { apiLimiter, authLimiter, flightSearchLimiter, hotelSearchLimiter, hotelImagesLimiter, copilotLimiter, travelCopilotLimiter } from "./middleware/rateLimit.js";
import { env } from "./config/env.js";
import vouchers from "./routes/vouchers.js";

// ─────────────── CORE ROUTES ───────────────
import auth from "./routes/auth.js";
import attendance from "./routes/attendance.js";
import leaves from "./routes/leaves.js";
import holidays from "./routes/holidays.js";
import uploads from "./routes/uploads.js";
import * as onboarding from "./routes/onboarding.js";
import masterDataRouter from "./routes/masterData.js";
import customerUsersRouter from "./routes/customerUsers.js";
import previewRoutes from "./routes/preview.js";
import flightRoutes from "./routes/flightRoutes.js";

// ✅ Approvals (MUST be statically mounted; do NOT safeMount)
import approvalsRouter from "./routes/approvals.js";
import approvalLinksRouter from "./routes/approvalLinks.js";
import actionLinksRouter from "./routes/actionLinks.js";
import { approvalLinkSecretSource } from "./utils/approvalLinkToken.js";

// ✅ Booking History (Booked/Cancelled outcomes + admin PDFs)
import bookingHistory from "./routes/bookingHistory.js";

// Newly added modules
import users from "./routes/users.js";
import stats from "./routes/stats.js";
import mySpaceRouter from "./routes/mySpace.js";
import myApprovalsRouter from "./routes/myApprovals.js";
import logs from "./routes/logs.js";
import stubs from "./routes/stubs.js";
import passwordRoutes from "./routes/password.js";

// ✅ Employees (HRMS master employee records)
import employeesRouter from "./routes/employees.js";

// ✅ HR assistant routers
import assistantRouter from "./routes/assistant.js";
import assistantHrRouter from "./routes/assistantHr.js";
import travelCopilotRoutes from "./routes/copilot.travel.js";
import { runPlutoBootCheck } from "./services/plutoBootCheck.js";
import { invokePlutoGemini } from "./utils/plutoGeminiInvoke.js";
import plutoVideoRouter from "./routes/pluto.video.js";
import plutoPanelRouter from "./routes/plutoPanel.js";
import copilotVideoConsent from "./routes/copilot.videoConsent.js";
import adminVideoRouter from "./routes/admin.video.js";


// 🔥 Background workers (NEW – safe add)
import { startBackgroundWorkers } from "./workers/index.js";

// ✅ Copilot router (manager / HR queries)
import copilotRouter from "./routes/copilot.js";

// ✅ HR / Manager dashboard overview router
import dashboardRouter from "./routes/dashboard.js";

// ✅ HR policies + org chart
import hrPoliciesRouter from "./routes/hrPolicies.js";
import hrOrgChartRouter from "./routes/hrOrgChart.js";

// ✅ Admin routes (reports, exports, vendor/business views, etc.)
import adminRouter from "./routes/admin.js";

// ✅ Admin analytics (for /api/admin/analytics)
import adminAnalyticsRouter from "./routes/adminAnalytics.js";

// ✅ Vendor & Business service capability routes
import vendorServicesRouter from "./routes/vendorServices.js";
import businessServicesRouter from "./routes/businessServices.js";

// ✅ Vendor / Customer master + self endpoints
import vendorsRouter from "./routes/vendors.js";
import customersRouter from "./routes/customers.js";
import gstRegistrationsRouter from "./routes/gstRegistrations.js";
import { staffBookingEmailSettingsRouter, workspaceBookingEmailSettingsRouter } from "./routes/bookingEmailSettings.js";
import directCustomersRouter from "./routes/directCustomers.js";
import adminBusinessMsaRouter from "./routes/admin.businessMsa.js";
import vendorCustomerSelfRouter from "./routes/vendorCustomerSelf.js";

// ✅ Workspace (customer/vendor/business logo + workspace meta)
import workspaceRouter from "./routes/workspace.js";

// ✅ Google Places (Hotels)
import placesRouter from "./routes/places.js";
import placesPhotoPublicRouter from "./routes/places.photo.public.js";

// ✅ NEW WORKFLOW: proposals
import proposalsRouter from "./routes/proposals.js";

// ✅ Image proxy (same-origin fetch for S3 assets)
import proxyRouter from "./routes/proxy.js";

// ✅ Remote Work Presence & Video Collaboration
import activityRoutes from "./routes/activity.js";
import presenceRoutes from "./routes/presence.js";
import meetingRoutes from "./routes/meetings.js";
import leadsRouter from "./routes/leads.js";
import plumconnectRouter from "./routes/plumconnect.js";
import crmCompaniesRouter from "./routes/crm.companies.js";
import crmContactsRouter from "./routes/crm.contacts.js";
import trainingRouter from "./routes/training.js";
import trainingProgressRouter from "./routes/trainingProgress.js";
import trainingReportRouter from "./routes/trainingReport.js";
import { requireHouse } from "./middleware/requireHouse.js";
import opportunitiesRouter from "./routes/opportunities.js";

// ✅ Shared location service — boot-time assertion of the trust-proxy assumption
import { logProxyTrustAssumption } from "./services/location.service.js";

/* ────────────────────────────────────────────────────────────────
 * D2C CONSUMER WALL — FAIL-CLOSED BOOT ASSERTION.
 *
 * Throws (refusing to start) when CONSUMER_JWT_SECRET is unset OR equal to
 * JWT_SECRET. Both are unrecoverable: with no secret nothing can be signed,
 * and with the SAME secret the wall does not exist — a consumer token would
 * verify against requireAuth.
 *
 * Runs BEFORE `express()` and before any router is mounted, so a
 * misconfigured process never serves a single request. This is deliberately
 * the opposite of utils/emailActionToken.ts's `|| JWT_SECRET || "dev-secret"`
 * chain, which degrades silently and is the exact failure this guards against.
 *
 * ⚠ DEPLOY GATE: CONSUMER_JWT_SECRET is now a hard boot requirement in EVERY
 * environment, local dev included. See .env.example.
 * ──────────────────────────────────────────────────────────────── */
import { assertConsumerSecretIsolated } from "./config/consumerAuth.js";
assertConsumerSecretIsolated();

const app = express();

/* ────────────────────────────────────────────────────────────────
 * GLOBAL APP SETTINGS
 * ──────────────────────────────────────────────────────────────── */
app.disable("x-powered-by");
app.set("trust proxy", 1);
// Stated out loud at boot because the line above is load-bearing for every
// resolved client location: `1` is correct only while exactly one proxy hop
// (ALB → app, direct CNAME) sits in front. Put a CDN/WAF there and req.ip
// silently becomes the edge address — nothing errors, every user just
// resolves to one city. Logged HERE, next to the assumption it describes, so
// whoever changes the 1 sees why it matters. See services/location.service.ts.
logProxyTrustAssumption();

// Prevent 304 with empty body on APIs
app.set("etag", false);

if (process.env.NODE_ENV !== "production") {
  app.set("json spaces", 2);
}

/* ────────────────────────────────────────────────────────────────
 * MIDDLEWARE ORDER (IMPORTANT)
 * ──────────────────────────────────────────────────────────────── */

// Request ID middleware — adds unique ID to every request for log correlation
app.use((req: any, res, next) => {
  req.requestId = randomUUID();
  res.setHeader("X-Request-Id", req.requestId);
  next();
});

// Logging first
// Query-string credentials (?token=…, ?key=…) are redacted — see utils/requestLogger.ts.
app.use(requestLogger());

// Security headers
app.use(helmetMiddleware);

// Handle preflight requests explicitly
app.options("*", corsMiddleware);

// CORS
app.use(corsMiddleware);

// Log suspicious requests
app.use((req, res, next) => {
  const suspicious = [
    "/.env", "/wp-admin", "/phpmyadmin",
    "/admin.php", "/.git", "/config.php",
    "/config.json", "/config.yml", "/config.xml",
    "/shell", "/cmd", "/eval",
  ];
  const path = req.path.toLowerCase();
  if (suspicious.some(s => path.includes(s)) && !path.startsWith("/api/")) {
    console.warn(
      `[SECURITY] Suspicious request blocked: ${req.method} ${req.path} IP: ${req.ip} UA: ${req.headers["user-agent"]}`
    );
    return res.status(404).json({ error: "Not found" });
  }
  next();
});

// Razorpay webhook — MUST be before express.json() to receive raw body
import razorpayWebhookRouter from "./routes/razorpay.webhook.js";
import razorpayWebhookD2cRouter from "./routes/razorpay.webhook.d2c.js";
import razorpayWebhookLinksRouter from "./routes/razorpay.webhook.links.js";
if (env.DEPLOYMENT_MODE === "plumbox") {
  // KEEP_IN_PLUMBOX — Razorpay webhook (Plumtrips Travel payments).
  // Must be mounted BEFORE express.json() so it receives the raw body.
  app.use("/api/webhooks", express.raw({ type: "application/json" }), razorpayWebhookRouter);

  /* The D2C (helloviza) MID's own webhook — POST /api/webhooks/razorpay-d2c.
   * Separate account, separate signing secret, so separate endpoint; see
   * routes/razorpay.webhook.d2c.ts for why not one endpoint trying both
   * secrets.
   *
   * THREE THINGS ABOUT THIS POSITION ARE LOAD-BEARING, and all three fail
   * as "Razorpay says delivery failed" rather than as anything that looks
   * like a routing bug:
   *
   *   express.raw() and BEFORE express.json() — the HMAC is computed over
   *   the exact bytes Razorpay sent. A JSON-parsed-then-reserialised body
   *   hashes to something the sender never signed, so every delivery would
   *   fail verification.
   *
   *   Ahead of the rate limiter and every auth layer, like the webhook
   *   above it — a webhook carries no session and must not be throttled
   *   into a retry storm.
   *
   *   Under /api/webhooks — WORKSPACE_EXEMPT below keys on the first two
   *   path segments, so this path inherits the workspace-resolution bypass
   *   for free. Mounted anywhere else it would meet requireWorkspace,
   *   which a webhook has no user or workspace to satisfy. */
  app.use("/api/webhooks", express.raw({ type: "application/json" }), razorpayWebhookD2cRouter);

  // Payment Links (B2B MID) — POST /api/webhooks/razorpay-links, its own
  // webhook registration and secret (RAZORPAY_LINKS_WEBHOOK_SECRET). Same
  // three position rules as the D2C endpoint above.
  app.use("/api/webhooks", express.raw({ type: "application/json" }), razorpayWebhookLinksRouter);
}

// WhatsApp Cloud API webhook (Expense Management inbound capture).
// MUST be before express.json() so POST /webhook receives the raw body for
// X-Hub-Signature-256 verification. Also mounted before the rate limiter so the
// 5s Meta ack window is never throttled.
import whatsappWebhookRouter from "./routes/whatsapp.webhook.js";
app.use("/api/whatsapp", express.raw({ type: "application/json" }), whatsappWebhookRouter);

// Travel-intake webhook (public "PlumTrips International Travel Information
// Form" → Apps Script → here). HMAC-signed, unauthenticated, creates
// HOUSE-tenant ManualBooking rows. MUST be before express.json() for the raw
// body HMAC check, same shape as the Razorpay webhook above.
import travelIntakeRouter from "./routes/intake.travel.js";
import publicTravelRequestRouter from "./routes/public.travelRequest.js";
import publicPartnerRequestRouter from "./routes/public.partnerRequest.js";
import publicPartnerTrackRouter from "./routes/public.partnerTrack.js";
import publicSupportContactRouter from "./routes/publicSupportContact.js";
if (env.DEPLOYMENT_MODE === "plumbox") {
  // KEEP_IN_PLUMBOX — manual bookings (and this intake feed) are Plumtrips Travel only.
  app.use("/api/intake", express.raw({ type: "application/json" }), travelIntakeRouter);
}

// JSON parser
app.use(
  express.json({
    limit: "10mb",
    strict: false,
    type: ["application/json", "application/*+json", "text/json", "text/plain"],
    verify: (req: any, _res, buf) => {
      if (buf && buf.length > 0) {
        try {
          req.rawBody = buf.toString("utf8");
        } catch {
          req.rawBody = buf.toString();
        }
      }
    },
  })
);

// URL-encoded
app.use(express.urlencoded({ extended: true, limit: "10mb" }));

// Cookies
app.use(cookieParser());

// Compression AFTER parsers
app.use(compression());

// Rate limiting — after CORS, before routes
app.use("/api", apiLimiter);
app.use("/api/auth", authLimiter);
app.use("/api/sbt/flights/search", flightSearchLimiter);
app.use("/api/sbt/hotels/search", hotelSearchLimiter);
app.use("/api/sbt/hotels/images", hotelImagesLimiter);
app.use("/api/copilot", copilotLimiter);
// Same copilotRouter as /api/copilot, so it takes the same cap.
app.use("/api/v1/copilot/manager", copilotLimiter);
app.use("/api/v1/copilot/travel", travelCopilotLimiter);

/* ────────────────────────────────────────────────────────────────
 * WORKSPACE SCOPING — runs after per-route requireAuth sets req.user.
 * Skips when req.user is absent (public/webhook routes).
 * Exempts: /api/auth, /api/health, /api/_probe, /api/webhooks
 * ──────────────────────────────────────────────────────────────── */
// "/api/consumer" — the D2C surface never resolves a CustomerWorkspace from
// the caller's identity. A consumer has no employer; middleware/
// requireConsumer.ts stamps the fixed synthetic D2C workspace instead
// (services/consumerWorkspace.ts). requireConsumer also deliberately sets
// req.consumer and NOT req.user, so this shim would skip the path on that
// alone — the exemption is belt-and-braces, and is what makes the behaviour
// independent of a future change to what requireConsumer attaches.
const WORKSPACE_EXEMPT = new Set(["/api/auth", "/api/health", "/api/_probe", "/api/webhooks", "/api/whatsapp", "/api/stubs", "/api/intake", "/api/public", "/api/consumer"]);
app.use("/api", (req: any, res, next) => {
  // Skip public routes
  const basePath = "/api" + (req.path.split("/").slice(0, 2).join("/") || "");
  if (WORKSPACE_EXEMPT.has(basePath) || !req.user) return next();
  return requireWorkspace(req, res, next);
});

// SaaS HRMS tenant route gate — blocks Travel routes for SAAS_HRMS workspaces
app.use("/api", blockTravelForSaas);

// Strip trailing slashes from all API routes
app.use((req, res, next) => {
  if (req.path !== '/' && req.path.endsWith('/')) {
    const query = req.url.slice(req.path.length);
    const safepath = req.path.slice(0, -1).replace(/\/+/g, '/');
    res.redirect(301, safepath + query);
    return;
  }
  next();
});

/**
 * No-store for fresh workflow data
 */
function noStore(_req: any, res: any, next: any) {
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  next();
}

// approvals + proposals + booking history + refresh should never be cached
app.use("/api/approvals", noStore);
app.use("/api/proposals", noStore);
app.use("/api/booking-history", noStore);
app.use("/api/auth/refresh", noStore);
if (env.DEPLOYMENT_MODE === "plumbox") {
  // SHARED_API — Vouchers (will be exposed via tenant API in Phase 4)
  app.use("/api/vouchers", requireAuth, requireWorkspace, requireFeature("vouchersEnabled"), vouchers);
}

// Native public travel-request form — unauthenticated, browser-facing.
// KEEP_IN_PLUMBOX — manual bookings (and this intake path) are Plumtrips
// Travel only, same convention as /api/intake above. Own per-route rate
// limiter is applied inside public.travelRequest.ts itself.
if (env.DEPLOYMENT_MODE === "plumbox") {
  app.use("/api/public", publicTravelRequestRouter);
  // Partner lead links (resolve + submit) — same conventions; own limiters,
  // per-code daily cap and Turnstile inside routes/public.partnerRequest.ts.
  app.use("/api/public", publicPartnerRequestRouter);
  // Student "Track my case" on a partner link — one-time email code, own token.
  app.use("/api/public", publicPartnerTrackRouter);
}

// Support-contact lookup — unauthenticated, used by useSupportEmail() across
// customer/vendor/pre-auth surfaces. Not gated to plumbox: works in every
// deployment mode, falling back to the CompanySettings schema default.
app.use("/api/public", publicSupportContactRouter);

/* ────────────────────────────────────────────────────────────────
 * HELLOVIZA PUBLIC CONTRACT (Phase 2a) — the consumer map, the
 * requirements slider, and lead capture. NO auth of any kind.
 *
 * Mounted here, on the /api/public prefix that is already in
 * WORKSPACE_EXEMPT above, so neither requireAuth nor the global
 * requireWorkspace shim ever runs on it. The two GETs read only PUBLISHED
 * VisaRule / VisaDestinationContent — global reference data with no PII —
 * and the POST creates the same zero-price HOUSE lead row the public
 * travel-request form does. See routes/public.visa.ts's header and
 * infra/design/helloviza-public-contract-2026-08-16.md.
 * ──────────────────────────────────────────────────────────────── */
import publicVisaRouter from "./routes/public.visa.js";
app.use("/api/public", publicVisaRouter);

/* ────────────────────────────────────────────────────────────────
 * PUBLIC — VISA PROFILE SCORE (/api/public/visa-score/*)
 *
 * Its own router beside the one above, and unauthenticated for the same
 * reason: the score exists to be used BEFORE someone applies, so gating it
 * behind a login would mean it only ever reaches people who already
 * converted. It is safe to be public because it requires no PII (the
 * inputs are option indices), persists nothing on any path, and reads only
 * the ruleset file and the country seed — no traveller, workspace, user or
 * case is reachable from it.
 *
 * The scoring weights never leave this process: see the §12.2 firewall in
 * routes/public.visaScore.ts, and publicVisaScore.test.ts, which greps
 * every serialised response for the delta values.
 * ──────────────────────────────────────────────────────────────── */
import publicVisaScoreRouter from "./routes/public.visaScore.js";
app.use("/api/public", publicVisaScoreRouter);

/* ────────────────────────────────────────────────────────────────
 * STATIC UPLOADS
 * ──────────────────────────────────────────────────────────────── */
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const uploadsDir = path.join(process.cwd(), "uploads");

const disableLocalUploads =
  String(process.env.DISABLE_LOCAL_UPLOADS || "").toLowerCase() === "true";

if (!disableLocalUploads) {
  app.use("/uploads", express.static(uploadsDir));
  if (process.env.NODE_ENV !== "production") {
    logger.info("Serving /uploads from", { path: uploadsDir });
  }
} else {
  if (process.env.NODE_ENV !== "production") {
    logger.info("Local /uploads serving is DISABLED (S3-only mode)");
  }
}

/* ────────────────────────────────────────────────────────────────
 * HEALTH / PROBE
 * ──────────────────────────────────────────────────────────────── */
app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    env: process.env.NODE_ENV || "development",
    uptime: process.uptime(),
    time: new Date().toISOString(),
  });
});

app.get("/api/_probe", (_req, res) => {
  res.status(200).send("ok");
});

// TEMPORARY DEBUG ROUTE — REMOVE AFTER TBO IP VERIFICATION (created May 2026)
app.get("/api/debug/myip", async (_req, res) => {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    const upstream = await fetch("https://api.ipify.org?format=json", {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    const data = await upstream.json();
    console.log("[DEBUG_MYIP]", data);
    return res.status(200).json(data);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.log("[DEBUG_MYIP] error", message);
    return res.status(502).json({ ok: false, error: message });
  } finally {
    clearTimeout(timeout);
  }
});

/* ────────────────────────────────────────────────────────────────
 * SAFE MOUNT (optional)
 * ──────────────────────────────────────────────────────────────── */
async function safeMount(prefix: string, modulePath: string) {
  try {
    const mod = await import((modulePath as unknown) as string);
    const router = (mod as any).default || mod;
    if (router) {
      app.use(prefix, router);
      logger.info("Mounted route", { prefix, modulePath });
    }
  } catch {
    if (process.env.NODE_ENV !== "production") {
      logger.info("Skipped mount (missing/failed)", { prefix, modulePath });
    }
  }
}

/* ────────────────────────────────────────────────────────────────
 * API ROUTES
 * ──────────────────────────────────────────────────────────────── */

if (env.DEPLOYMENT_MODE === "plumbox") {
  // SHARED_API — Google Places (Hotels) (will be exposed via tenant API in Phase 4)
  //
  // ORDER MATTERS. The public hotel-photo route is mounted FIRST so it answers
  // before placesRouter's blanket requireAuth can reject it. It exposes exactly
  // one GET (an image, by HotelCode, from our own cache — see the file header);
  // everything else under /api/places falls through to the authed router below.
  app.use("/api/places", placesPhotoPublicRouter);
  app.use("/api/places", placesRouter);

  // KEEP_IN_PLUMBOX — Proposals (Plumtrips Travel workflow)
  app.use("/api/proposals", proposalsRouter);
}

// Auth & users (signup/invite-accept are public routes on the same prefix)
import signupRouter from "./routes/auth.signup.js";
app.use("/api/auth", signupRouter);
app.use("/api/auth", auth);

/* ────────────────────────────────────────────────────────────────
 * D2C CONSUMER AUTH (helloviza.ai) — a SEPARATE identity universe.
 *
 * Never behind requireAuth: /signup and /login are public, and /logout and
 * /me gate on requireConsumer INSIDE the router. requireConsumer verifies
 * with CONSUMER_JWT_SECRET, so a B2B token fails there on SIGNATURE — and,
 * symmetrically, a consumer token fails at every B2B verifier for the same
 * reason, with no B2B file changed. See
 * infra/design/helloviza-consumer-identity-wall-2026-08-15.md.
 *
 * "/api/consumer" is in WORKSPACE_EXEMPT above — a consumer has no
 * CustomerWorkspace to resolve.
 * ──────────────────────────────────────────────────────────────── */
import consumerAuthRouter from "./routes/consumer.auth.js";
app.use("/api/consumer/auth", consumerAuthRouter);

/* ────────────────────────────────────────────────────────────────
 * Mobile-OTP sign-in and sign-up — /api/consumer/auth/mobile/{start,
 * verify,complete}. PUBLIC, like the /signup and /login it sits beside:
 * proving you hold a phone number is the credential, so requiring a
 * session to do it would be circular.
 *
 * Mounted UNDER /auth rather than beside the older /api/consumer/mobile
 * router, because these are auth endpoints that happen to use SMS, not
 * profile endpoints. The other one verifies a number for somebody already
 * signed in and is session-gated router-wide; this one has no session to
 * gate on and pays for that with Turnstile plus per-NUMBER rate limits.
 * See routes/consumer.mobileAuth.ts for why they are two files.
 * ──────────────────────────────────────────────────────────────── */
import consumerMobileAuthRouter from "./routes/consumer.mobileAuth.js";
app.use("/api/consumer/auth/mobile", consumerMobileAuthRouter);

/* The consumer's own profile — passports, addresses, co-travellers and the
 * shared document locker. Every route inside gates on requireConsumer and
 * filters on req.consumer.id; there is no by-id lookup and no admin view.
 * See routes/consumer.profile.ts. */
import consumerProfileRouter from "./routes/consumer.profile.js";
app.use("/api/consumer/profile", consumerProfileRouter);

/* ────────────────────────────────────────────────────────────────
 * Mobile verification — /api/consumer/mobile/otp/{send,resend,verify}.
 *
 * A SEPARATE router from the profile above even though it writes one field
 * on the profile document, because the two have different middleware: these
 * routes carry a Turnstile gate and a cost-based rate limiter that no other
 * profile route wants, and folding them in would mean either applying those
 * to the whole profile router or wiring per-route middleware into a file
 * whose guarantee is that its guard is mounted router-wide.
 *
 * It is also the ONLY writer of contact.mobileVerified — see that file's
 * header for why that list must stay short. */
import consumerMobileOtpRouter from "./routes/consumer.mobileOtp.js";
app.use("/api/consumer/mobile", consumerMobileOtpRouter);

/* ────────────────────────────────────────────────────────────────
 * The D2C visa cases — /api/consumer/applications.
 *
 * Same wall as the profile router above (requireConsumer inside the
 * router itself), and the same OWN-scope posture: every read filters on
 * req.consumer.id LITERALLY, because all consumers share one synthetic
 * workspace and the workspaceScope plugin fails open.
 *
 * A POST here mints BOTH a lightweight VisaRequest and a VisaApplication
 * (the A-prime shape), so a consumer's case enters the existing ops
 * pipeline with no ops-side branching. See routes/consumer.applications.ts. */
import consumerApplicationsRouter from "./routes/consumer.applications.js";
app.use("/api/consumer/applications", consumerApplicationsRouter);

/* ────────────────────────────────────────────────────────────────
 * The consumer's payment history — /api/consumer/payments.
 *
 * READ-ONLY, and one row per payment Razorpay actually captured. It
 * takes no money and holds no balance: there is no wallet, credit or
 * invoice model in this system, so this router deliberately exposes no
 * field one could be faked from. See routes/consumer.payments.ts. */
import consumerPaymentsRouter from "./routes/consumer.payments.js";
app.use("/api/consumer/payments", consumerPaymentsRouter);

/* ────────────────────────────────────────────────────────────────
 * The consumer's own tax invoices — /api/consumer/invoices.
 *
 * READ-ONLY. Own-scoped through the APPLICATION (consumerId), never
 * through the workspace: a D2C invoice's workspaceId is the shared
 * house Customer._id, so a workspace query would hand every consumer
 * everyone else's receipt. See routes/consumer.invoices.ts. */
import consumerInvoicesRouter from "./routes/consumer.invoices.js";
app.use("/api/consumer/invoices", consumerInvoicesRouter);

/* ────────────────────────────────────────────────────────────────
 * The consumer's support cases — /api/consumer/support.
 *
 * A POST here creates a REAL Ticket on the shared B2B model, with
 * sourceChannel "WEB" and a consumerId, so it lands in the same
 * /admin/tickets queue an emailed case does and needs no ops-side
 * branching to be worked.
 *
 * The GET is own-scoped on req.consumer.id and returns a hand-written
 * allowlist projection: a Ticket carries assignment, SLA timers, Gemini
 * extractions and an ops tag vocabulary, none of which is a consumer's to
 * read. See routes/consumer.support.ts. */
import consumerSupportRouter from "./routes/consumer.support.js";
app.use("/api/consumer/support", consumerSupportRouter);

/* ────────────────────────────────────────────────────────────────
 * The consumer's SAVED COUNTRIES — /api/consumer/saved.
 *
 * Bookmarks, own-scoped like every other consumer collection. Not
 * PII-encrypted: a saved destination is a preference, not identity data
 * (models/SavedCountry.ts states the distinction). Rows are enriched
 * from the static country seed server-side, so the client never holds a
 * second copy of the catalogue vocabulary. */
import consumerSavedRouter from "./routes/consumer.saved.js";
app.use("/api/consumer/saved", consumerSavedRouter);

/* ────────────────────────────────────────────────────────────────
 * The consumer's own VISA PROFILE SCORES — /api/consumer/visa-score.
 *
 * READ-ONLY, and session-gated. The public scoring surface lives at
 * /api/public/visa-score and is deliberately unauthenticated; this is the
 * account side of the same feature, and it returns nothing but rows that
 * already belong to the caller.
 *
 * The stored rows carry the score and the FILTERED explanation only —
 * models/VisaScoreAssessment.ts has no path a raw answer could occupy, so
 * there is no sensitive value here for a read to expose. */
import consumerVisaScoreRouter from "./routes/consumer.visaScore.js";
app.use("/api/consumer/visa-score", consumerVisaScoreRouter);

/* ────────────────────────────────────────────────────────────────
 * The consumer's own DELETE-MY-ACCOUNT — /api/consumer/erasure.
 *
 * IT DELETES NOTHING. The POST raises a ConsumerErasureRequest in state
 * `requested` and returns; the erasure itself is reviewed and executed by
 * a Super Admin (routes/admin.consumerErasure.ts). That split is not
 * caution for its own sake — a paid consumer has a tax invoice that has to
 * survive with its number series gapless, the cascade crypto-shreds a key
 * with no undo, and an application already lodged with an embassy cannot
 * be recalled. All three are judgements made by a human reading the
 * dry-run plan, not by a button. See routes/consumer.erasure.ts. */
import consumerErasureRouter from "./routes/consumer.erasure.js";
app.use("/api/consumer/erasure", consumerErasureRouter);

/* ────────────────────────────────────────────────────────────────
 * DEV-ONLY consumer stub login — /api/consumer/dev-auth.
 *
 * Real Google/Microsoft OAuth for helloviza.ai is being built separately.
 * Until it lands, this issues a REAL consumer session (real secret, real
 * cookies, real requireConsumer, real revocation) for a SEEDED consumer
 * without a password, so everything downstream of "who is the current
 * consumer" can be built and verified.
 *
 * ⚠ THE IMPORT IS DYNAMIC AND CONDITIONAL, AND THAT IS THE POINT.
 * A static `import` is hoisted and evaluated unconditionally, so wrapping a
 * static import's MOUNT in an if() would still load the module in
 * production. Awaiting the import inside the guard means that in production
 * the module is never evaluated, the router never exists, and the path is a
 * plain 404 — not a 403, which would confirm the endpoint is there.
 *
 * The router independently refuses to load, and refuses every request, when
 * NODE_ENV === "production" (routes/consumer.devAuth.ts). Two gates, because
 * this one is a property of this call site and one careless edit away.
 * ──────────────────────────────────────────────────────────────── */
if (process.env.NODE_ENV !== "production") {
  const { default: consumerDevAuthRouter } = await import("./routes/consumer.devAuth.js");
  app.use("/api/consumer/dev-auth", consumerDevAuthRouter);
  logger.warn(
    "DEV-ONLY consumer stub login mounted at /api/consumer/dev-auth — issues sessions with NO password",
  );
}

// Self-service signup (fully public — no requireAuth)
import selfServiceSignupRouter from "./routes/signup.js";
app.use("/api/signup", selfServiceSignupRouter);

// SaaS HRMS self-service signup (fully public — no requireAuth)
import saasSignupRouter from "./routes/saas.signup.js";
app.use("/api/saas", saasSignupRouter);

// SaaS HRMS setup-progress API (authenticated)
import saasSetupRouter from "./routes/saas.setup.js";
app.use("/api/saas", saasSetupRouter);

app.use("/api/users", users);

// HRMS
app.use("/api/employees", employeesRouter);
app.use("/api/stats", stats);
// My Space (/profile/me) — caller-own aggregates, see docs/design/my-space-v3/build-plan.md
app.use("/api/my-space", mySpaceRouter);
app.use("/api/my-approvals", myApprovalsRouter);
app.use("/api/logs", logs);
app.use("/api/attendance", attendance);
app.use("/api/leaves", leaves);
app.use("/api/holidays", holidays);

// Uploads
app.use("/api/uploads", uploads);

// Documents (employee document vault)
import documentsRouter from "./routes/documents.js";
app.use("/api/documents", documentsRouter);

// Onboarding & master
app.use("/api/onboarding", (onboarding as any).default || onboarding);
app.use("/api/master-data", masterDataRouter);

// Department & Designation master lists
import masterDataDeptRouter from "./routes/masterData.departments.js";
app.use("/api/master-data", masterDataDeptRouter);

app.use("/api/password", passwordRoutes);

// Vendor & business
if (env.DEPLOYMENT_MODE === "plumbox") {
  // KEEP_IN_PLUMBOX — Vendor / Business / Customer master + self endpoints (Plumtrips Travel)
  app.use("/api/vendor-services", vendorServicesRouter);
  app.use("/api/business-services", businessServicesRouter);
  app.use("/api/vendors", vendorsRouter);
  // Ticket / voucher email settings: /api/customers/:id/booking-email-settings (staff only).
  app.use("/api/customers", staffBookingEmailSettingsRouter);
  // GST registrations first: /api/customers/:id/gst-registrations[/...] (R2).
  app.use("/api/customers", gstRegistrationsRouter);
  app.use("/api/customers", customersRouter);
  app.use("/api/admin/direct-customers", directCustomersRouter);
  app.use("/api/admin/businesses", adminBusinessMsaRouter);
  app.use("/api/customer/users", customerUsersRouter);
  app.use("/api", vendorCustomerSelfRouter);
}

// Workspace
app.use("/api/v1/workspace", workspaceRouter);

// Expense Bands
import expenseBandsRouter from "./routes/expenseBands.js";
app.use("/api/v1/workspace", expenseBandsRouter);

// Expense Management — read API + export (Sprint 3a). Tenant-scoped; role-gated
// in-handler (Finance/Admin see all workspace expenses, others see own).
import expensesRouter from "./routes/expenses.js";
// Approval-engine sub-step 1: expense capabilities live in the per-person
// grant store; this loads the caller's grant once per request onto req.user
// so expense.access.ts's synchronous predicates can read it.
import { attachExpenseGrant } from "./services/expenseGrants.service.js";
app.use("/api/expenses", requireAuth, requireWorkspace, attachExpenseGrant, requireFeature("expensesEnabled"), expensesRouter);

// Expense categories (Layer 1) — tenant-scoped managed category list.
import expenseCategoriesRouter from "./routes/expenseCategories.js";
app.use("/api/expense-categories", requireAuth, requireWorkspace, attachExpenseGrant, requireFeature("expensesEnabled"), expenseCategoriesRouter);

// Expense reports (Layer 2) — tenant-scoped; owner-only mutations, admin-all reads.
import expenseReportsRouter from "./routes/expenseReports.js";
app.use("/api/reports", requireAuth, requireWorkspace, attachExpenseGrant, requireFeature("expensesEnabled"), expenseReportsRouter);

// Expense administration — the assignment surface (capabilities + manager).
// Tenant-scoped; expense-Admin-gated in-router (isAdmin from expense.access).
import expenseAdminRouter from "./routes/expenseAdmin.js";
app.use("/api/expense-admin", requireAuth, requireWorkspace, attachExpenseGrant, requireFeature("expensesEnabled"), expenseAdminRouter);

// Expense advances (System B) — cash advances, a peer of claims. Gated behind
// BOTH expensesEnabled AND advancesEnabled (requireExpenseAdvancesFeature runs
// the expenses check first, then the advances opt-in).
import expenseAdvancesRouter from "./routes/expenseAdvances.js";
import { requireExpenseAdvancesFeature } from "./middleware/requireFeature.js";
app.use("/api/expense-advances", requireAuth, requireWorkspace, attachExpenseGrant, requireExpenseAdvancesFeature, expenseAdvancesRouter);

// Reports hub (Activity Logs report) — fused claim+advance audit stream on the
// shared report contract. Tenant-scoped; seesAll (finance/admin) gated in-router.
import expenseActivityRouter from "./routes/expenseActivity.js";
app.use("/api/expense-activity", requireAuth, requireWorkspace, attachExpenseGrant, requireFeature("expensesEnabled"), expenseActivityRouter);

// CSTEP hotel-option photos — PUBLIC (an <img> can't send the Bearer token),
// by opaque token only; mounted before every authed /api/cstep router.
import cstepHotelPhotosRouter from "./routes/cstep.hotelPhotos.js";
app.use("/api/cstep/hotel-photos", cstepHotelPhotosRouter);

// CSTEP Travel & Claim Portal (Phase 3) — pre-trip travel request form.
// Tenant-scoped via req.workspaceObjectId in-router; owner-only mutations.
import cstepRouter from "./routes/cstep.js";
// Vendor Master — own file, same chain. Mounted first so its paths never
// fall through to a cstep.ts route.
import cstepVendorsRouter from "./routes/cstep.vendors.js";
app.use("/api/cstep/vendors", requireAuth, requireWorkspace, requireFeature("cstepEnabled"), cstepVendorsRouter);
// Project Master — own file, same chain.
import cstepProjectsRouter from "./routes/cstep.projects.js";
app.use("/api/cstep/projects", requireAuth, requireWorkspace, requireFeature("cstepEnabled"), cstepProjectsRouter);
// Event Master (#15) — own file, same chain.
import cstepEventsRouter from "./routes/cstep.events.js";
app.use("/api/cstep/events", requireAuth, requireWorkspace, requireFeature("cstepEnabled"), cstepEventsRouter);
// Vendor payables + Finance payment upload — own file, same chain.
import cstepVendorPayablesRouter from "./routes/cstep.vendorPayables.js";
app.use("/api/cstep/vendor-payables", requireAuth, requireWorkspace, requireFeature("cstepEnabled"), cstepVendorPayablesRouter);
// Finance "Export to Tally" + its Admin settings — own file, same chain.
import cstepTallyRouter from "./routes/cstep.tally.js";
app.use("/api/cstep/tally", requireAuth, requireWorkspace, requireFeature("cstepEnabled"), cstepTallyRouter);
// Notification settings (CSTEP's own sender mailbox + Admin recipients) — own file, same chain.
import cstepNotificationSettingsRouter from "./routes/cstep.notificationSettings.js";
app.use("/api/cstep/notifications", requireAuth, requireWorkspace, requireFeature("cstepEnabled"), cstepNotificationSettingsRouter);
// Finance bulk reimbursement (export + import of the finance queue) — own file, same chain.
import cstepReimbursementsRouter from "./routes/cstep.reimbursements.js";
app.use("/api/cstep/reimbursements", requireAuth, requireWorkspace, requireFeature("cstepEnabled"), cstepReimbursementsRouter);
// CSTEP Training — screenshot slide decks + per-user deck progress (routes/
// cstep.training.ts) and the Team Training report for CSTEP Admin / Finance
// (routes/cstep.trainingReport.ts, mounted first). Same chain, so both exist
// only where the workspace has CSTEP on.
import cstepTrainingReportRouter from "./routes/cstep.trainingReport.js";
import cstepTrainingRouter from "./routes/cstep.training.js";
app.use("/api/cstep/training/report", requireAuth, requireWorkspace, requireFeature("cstepEnabled"), cstepTrainingReportRouter);
app.use("/api/cstep/training", requireAuth, requireWorkspace, requireFeature("cstepEnabled"), cstepTrainingRouter);
app.use("/api/cstep",requireAuth, requireWorkspace, requireFeature("cstepEnabled"), cstepRouter);

// Visa module (Phase 2a) — read-only destination/rule/content API behind
// the destination picker. VisaRule/VisaDestinationContent are global
// reference data, not workspace-scoped, but the module is still gated by
// workspace context + the visaEnabled feature flag.
import visaRouter from "./routes/visa.js";
app.use("/api/visa", requireAuth, requireWorkspace, requireFeature("visaEnabled"), visaRouter);

// Visa module (Phase 6a) — the concierge console API. STAFF routes,
// deliberately mounted WITHOUT requireWorkspace/requireFeature: an agent
// works applications across every customer workspace, not just their own
// (docs/audits/visa-module-recon.md §3, §9). Gated purely on the
// visaApplication permission key, per-route inside admin.visa.ts — same
// shape as routes/admin.sessions.ts (requireAuth + a permission gate,
// nothing tenancy-related at mount time).
import adminVisaRouter from "./routes/admin.visa.js";
app.use("/api/admin/visa", adminVisaRouter);

// Visa module (Phase 7a) — fee and rule management API. Same mount prefix
// as adminVisaRouter above (a second router at the same path — Express
// tries them in registration order), separated into its own file because
// it's a different concern: the fee/rule master data every quote is built
// from, not the application queue. Gated purely on visaApplication FULL —
// see routes/admin.visa.rules.ts's file header.
import adminVisaRulesRouter from "./routes/admin.visa.rules.js";
app.use("/api/admin/visa", adminVisaRulesRouter);

// Visa module (Phase 9d) — CSV/XLSX report exports (case log, activity,
// status, progress). Same mount prefix again — a third router alongside
// adminVisaRouter/adminVisaRulesRouter above. Gated purely on
// visaApplication READ (reports never mutate) — see routes/
// admin.visa.reports.ts's file header.
import adminVisaReportsRouter from "./routes/admin.visa.reports.js";
app.use("/api/admin/visa", adminVisaReportsRouter);

// Visa module (Phase 9f) — the ops dashboard (queue health, at-risk,
// workload, throughput, outcomes, value). Same mount prefix again — a
// fourth router alongside the three above. Gated purely on
// visaApplication READ, workspace-agnostic by design — see routes/
// admin.visa.dashboard.ts's file header.
import adminVisaDashboardRouter from "./routes/admin.visa.dashboard.js";
app.use("/api/admin/visa", adminVisaDashboardRouter);

/* Milestone 1 (D2C tracking) — THE MASTER SHEET. Its own prefix rather
 * than another router at /api/admin/visa, because it reads a different
 * collection (VisaD2CLead) and answers a commercial question, not an ops
 * one: its most valuable rows are the people the concierge queue
 * correctly refuses to show, because they have no ticket yet. Same
 * visaApplication READ gate. See routes/admin.visa.masterSheet.ts. */
import adminVisaMasterSheetRouter from "./routes/admin.visa.masterSheet.js";
app.use("/api/admin/visa/master-sheet", adminVisaMasterSheetRouter);

/* THE CONSUMER REGISTRY — one row per helloviza.ai ACCOUNT, where the
 * master sheet above is one row per account-per-corridor. Deliberately
 * NOT under /api/admin/visa: it is not a visa surface. A consumer who
 * registered and has never opened a corridor is invisible on every visa
 * read in this app and is exactly who this endpoint exists to show, so
 * mounting it under the visa prefix would misfile it by its gate rather
 * than by its subject. It shares the visaApplication READ gate because
 * that is who may see the D2C population, not because it is about visas.
 * See routes/admin.consumers.ts. */
import adminConsumersRouter from "./routes/admin.consumers.js";
app.use("/api/admin/consumers", adminConsumersRouter);

/* The ERASURE QUEUE — /api/admin/consumer-erasure. Review and execute a
 * consumer's deletion request. Reading and reviewing sit on the same
 * visaApplication READ gate the registry above uses (same population, same
 * purpose); approving, rejecting and EXECUTING are SUPERADMIN-only, checked
 * with isSuperAdmin() rather than a permission key, because a key can be
 * granted to a level and this cannot. Sibling prefix to /admin/consumers
 * rather than a path under it: the queue is a list of REQUESTS, not of
 * consumers, and half its rows point at accounts that no longer exist.
 * See routes/admin.consumerErasure.ts. */
import adminConsumerErasureRouter from "./routes/admin.consumerErasure.js";
app.use("/api/admin/consumer-erasure", adminConsumerErasureRouter);

/* Per-user visible Header groups — /api/admin/nav-preferences. A DISPLAY
 * preference (User.visibleNavGroups), not a permission: SUPERADMIN-only set /
 * clear / read, every change audit-logged. See routes/adminNavPreferences.ts
 * and docs/audits/nav-visible-groups-audit.md. */
import adminNavPreferencesRouter from "./routes/adminNavPreferences.js";
app.use("/api/admin/nav-preferences", adminNavPreferencesRouter);

// Visa module (2026-08-09) — the cross-workspace ROSTER: every customer
// workspace with its real KPIs, and a drill-in to any one workspace's
// full traveller roster. A fifth router at the same prefix, gated on the
// same visaApplication READ.
//
// This one INVERTS the customer dashboard's scoping: the caller names an
// arbitrary workspaceId instead of resolving to their own, so its gate is
// the entire protection — registered router-level, before any handler.
// See routes/admin.visa.roster.ts's file header for the full reasoning.
import adminVisaRosterRouter from "./routes/admin.visa.roster.js";
app.use("/api/admin/visa", adminVisaRosterRouter);

// Visa module (Phase 10d) — bulk XLSX/CSV export+import for the fee/rule
// master, so ops can review and edit many checklist-imported DRAFT rules
// (pricing, ETA, visaCategory) in one pass instead of one at a time in the
// console's modal. Same mount prefix again — a fifth router alongside the
// four above. FULL-gated, update-only, never publishes — see routes/
// admin.visa.rules.importExport.ts's file header.
import adminVisaRulesImportExportRouter from "./routes/admin.visa.rules.importExport.js";
app.use("/api/admin/visa", adminVisaRulesImportExportRouter);

// Visa module — PER-GROUP writes for VisaRule.documentGroups, the field
// the customer checklist actually renders. A sixth router on the same
// prefix. Until this existed, documentGroups was editable only through the
// XLSX REQUIREMENTS sheet above, while the rule editor's own document
// section wrote `documentRequirements` — a superseded field no customer
// reads. See routes/admin.visa.rules.documentGroups.ts's file header.
import adminVisaRuleDocumentGroupsRouter from "./routes/admin.visa.rules.documentGroups.js";
app.use("/api/admin/visa", adminVisaRuleDocumentGroupsRouter);

// Workspace provisioning (onboarding, invites)
import onboardingRouter from "./routes/workspace.onboarding.js";
import inviteRouter from "./routes/workspace.invites.js";
import workspaceBrandingRouter from "./routes/workspace.branding.js";
import travellerProfilesRouter from "./routes/workspace.travellers.js";
app.use("/api/workspace/onboarding", onboardingRouter);
app.use("/api/workspace/invites", inviteRouter);
app.use("/api/workspace/branding", workspaceBrandingRouter);
app.use("/api/workspace/travellers", travellerProfilesRouter);
// Ticket / voucher email settings, read-only for a Workspace Leader (own company only).
app.use("/api/workspace/booking-email-settings", workspaceBookingEmailSettingsRouter);

// Travel Policy module (docs/audits/travel-policy-audit.md). Client entry:
// the caller's own workspace (feature flag + leader/approver checked inside).
// Staff entry: SuperAdmin or a HOUSE user with the travelPolicy grant.
import { clientTravelPolicyRouter, staffTravelPolicyRouter } from "./routes/travelPolicy.js";
app.use("/api/workspace/travel-policy", requireAuth, requireWorkspace, clientTravelPolicyRouter);
app.use("/api/admin/travel-policy", requireAuth, staffTravelPolicyRouter);

// Workspace projects (docs/audits/cstep-config-audit.md §8). Client entry:
// Workspace Leaders of their own workspace. Staff entry: SuperAdmin, or a
// HOUSE user with ADMIN or Admin Queue WRITE.
import { clientProjectsRouter, staffProjectsRouter } from "./routes/workspaceProjects.js";
app.use("/api/workspace/projects", requireAuth, requireWorkspace, clientProjectsRouter);
app.use("/api/admin/workspace-projects", requireAuth, staffProjectsRouter);
// §28 B: travel desk people — Workspace Leader (own company) and Plumtrips staff (any company).
import { clientTravelDeskRouter, staffTravelDeskRouter } from "./routes/travelDeskList.js";
app.use("/api/workspace/travel-desk", requireAuth, requireWorkspace, clientTravelDeskRouter);
app.use("/api/admin/travel-desk", requireAuth, staffTravelDeskRouter);
// §28 C: travel request report (Workspace Leader: own company; staff: any company).
import { clientRequestReportRouter, staffRequestReportRouter } from "./routes/requestTrailReport.js";
app.use("/api/workspace/request-report", requireAuth, requireWorkspace, clientRequestReportRouter);
app.use("/api/admin/request-report", requireAuth, staffRequestReportRouter);

// SUPERADMIN provisioning
import { requireSuperAdmin } from "./middleware/requireSuperAdmin.js";
import superadminWorkspacesRouter from "./routes/superadmin.workspaces.js";
app.use("/api/superadmin", requireAuth, requireSuperAdmin, superadminWorkspacesRouter);

// Copilot & Pluto
if (env.DEPLOYMENT_MODE === "plumbox") {
  // KEEP_IN_PLUMBOX — Travel copilot (Plumtrips Travel ops)
  app.use("/api/v1/copilot/travel", requireAuth, requireWorkspace, requireFeature("sbtEnabled"), travelCopilotRoutes);

  // Pluto AI provider boot check (loud warning if a tier's key is missing;
  // optional Gemini ping behind PLUTO_BOOT_PING). Fire-and-forget — never
  // crashes boot for a missing fallback.
  void runPlutoBootCheck({
    pingGemini: (p) => invokePlutoGemini(p),
  });
}
// requireWorkspace added with the 0.3/Phase-3 video scoping fix: these routes
// now key on workspaceId (matching the consumer in copilot.travel.ts) instead
// of the legacy tenantId, which collapsed every internal user to "staff".
app.use("/api/v1/pluto/video", requireAuth, requireWorkspace, plutoVideoRouter);
app.use("/api/v1/pluto/panel", plutoPanelRouter);
app.use("/api/copilot", copilotRouter);
app.use("/api/v1/copilot/manager", copilotRouter);
app.use("/api/assistant", assistantRouter);
app.use("/api/assistant", assistantHrRouter);
app.use("/api/v1/copilot/video", copilotVideoConsent);
app.use("/api/v1/admin", adminVideoRouter);

// Flights
if (env.DEPLOYMENT_MODE === "plumbox") {
  // KEEP_IN_PLUMBOX — Legacy flight routes (Plumtrips Travel)
  app.use("/api/v1/flights", flightRoutes);
}

// SBT (Self-Booking Tool) — TBO integration
import sbtFlightsRouter from "./routes/sbt.flights.js";
import sbtHotelsRouter from "./routes/sbt.hotels.js";
import sbtRequestsRouter from "./routes/sbt.requests.js";
import sbtWalletRouter from "./routes/sbt.wallet.js";
import sbtInvoiceToRouter from "./routes/sbt.invoiceTo.js";
import sbtConfigRouter from "./routes/sbt.config.js";
import sbtCityImageRouter from "./routes/sbt.cityImage.js";
import travelFormRouter from "./routes/travelForm.js";
// Customer-facing READ-ONLY booking history (TravelBooking mirror, no feature gate)
import myBookingsRouter from "./routes/myBookings.js";
import webCheckinCustomerRouter from "./routes/webCheckin.customer.js";
import myBookingsRevenueRouter from "./routes/myBookings.revenue.js";
import partnerCasesRouter from "./routes/partner.cases.js";

if (env.DEPLOYMENT_MODE === "plumbox") {
  // SHARED_API — SBT (Self-Booking Tool) routes (will be exposed via tenant API in Phase 4)
  app.use("/api/sbt/flights", sbtFlightsRouter);
  app.use("/api/sbt/hotels", sbtHotelsRouter);
  app.use("/api/sbt/requests", sbtRequestsRouter);
  app.use("/api/sbt/wallet", sbtWalletRouter);
  app.use("/api/sbt/invoice-to", sbtInvoiceToRouter);
  app.use("/api/sbt/config", sbtConfigRouter);
  app.use("/api/sbt/city-image", sbtCityImageRouter);
  app.use("/api/travel-forms", requireAuth, requireWorkspace, requireFeature("travelFormEnabled"), travelFormRouter);
  // Partner revenue share dashboard — mounted BEFORE /api/my-bookings so it is
  // matched first. Its own requireFeature("revenueShareEnabled") +
  // requireInvoiceAccess live inside the router.
  app.use("/api/my-bookings/revenue", requireAuth, requireWorkspace, myBookingsRevenueRouter);
  // Partner case tracker — the partner workspace's own partner-link leads.
  // Its own partnerCasesEnabled gate + requireInvoiceAccess inside.
  app.use("/api/partner/cases", requireAuth, requireWorkspace, partnerCasesRouter);
  // Read-only booking history for any authenticated workspace member — NO requireFeature
  // Web check-in (routes/webCheckin.customer.ts) shares the path and the ONE
  // middleware run; its router falls through to myBookingsRouter on no match.
  app.use("/api/my-bookings", requireAuth, requireWorkspace, webCheckinCustomerRouter, myBookingsRouter);
}

// SBT Admin (offer config)
import adminSBTRouter from "./routes/admin.sbt.js";
// Partner revenue share config (SUPERADMIN only)
import adminPartnerRevenueRouter from "./routes/admin.partnerRevenue.js";
// Admin Billing Console
import adminBillingRouter from "./routes/admin.billing.js";
// Unified Billing (TravelBooking — all services)
import unifiedBillingRoutes from "./routes/admin.unified.billing.js";
// SBT Business Wallets — every company's credit line (SUPERADMIN only)
import adminBusinessWalletsRouter from "./routes/admin.businessWallets.js";
// Wallet billing mode + SBT invoicing settings (walletBillingMode grant) — mounted first.
import adminWalletBillingRouter from "./routes/admin.walletBilling.js";

if (env.DEPLOYMENT_MODE === "plumbox") {
  // KEEP_IN_PLUMBOX — Travel admin (SBT config, billing console, unified billing)
  app.use("/api/admin/sbt", requireAuth, requireWorkspace, requireFeature("sbtEnabled"), adminSBTRouter);
  // requireAuth + requireAdmin + requireSuperAdmin inside the router, same as /api/admin/sbt/margins.
  app.use("/api/admin/partner-revenue", requireAuth, requireWorkspace, adminPartnerRevenueRouter);
  app.use("/api/admin/business-wallets", adminWalletBillingRouter);
  app.use("/api/admin/business-wallets", adminBusinessWalletsRouter);
  app.use("/api/admin/billing", requireAuth, requireWorkspace, requireFeature("sbtEnabled"), adminBillingRouter);
  // NO requireFeature — same reasoning as /api/my-bookings. These are READ-ONLY
  // travel-spend aggregations over the cost-free TravelBooking mirror, and the
  // router enforces per-caller scope itself (resolveAccessScope: GLOBAL for
  // admins, ORG by tenantId for customer leaders/approvers, OWN otherwise). A
  // capability flag (sbtEnabled) must not gate a customer from reading their own
  // org's booking history, so SBT-off customers (e.g. manual-only) can load it.
  app.use("/api/admin/unified", requireAuth, requireWorkspace, unifiedBillingRoutes);
}

// Dashboards
app.use("/api/dashboard", dashboardRouter);

// Per-user UI preferences (Travel Spend show/hide cards) — own row only.
import mePreferencesRouter from "./routes/me.preferences.js";
app.use("/api/me/preferences", requireAuth, mePreferencesRouter);

// HR
app.use("/api/hr/policies", hrPoliciesRouter);
app.use("/api/hr", hrOrgChartRouter);

// Admin — Demo Platform (impersonation endpoints, audit log) — mounted before
// broad /api/admin routers so that adminAnalyticsRouter's router.use(requireAdmin)
// does not intercept these paths before admin.demo's own demoAccess-based gate.
import adminDemoRouter from "./routes/admin.demo.js";
app.use("/api/admin/demo", adminDemoRouter);

// Manual Bookings — mounted before broad /api/admin routers so that
// adminAnalyticsRouter's router.use(requireAdmin) does not intercept
// these paths before manualBookingsRouter (which uses billing-access
// instead of requireAdmin to allow RM-scoped access).
import manualBookingsRouter from "./routes/manualBookings.js";
// Invoices + Credit Notes (staff) and the notification bell sit before the
// broad /api/admin routers for the same reason: adminAnalyticsRouter's
// router.use(requireAdmin) refused Plumtrips staff (EMPLOYEE in HOUSE) holding
// the invoices / creditnotes grant before requireBillingStaff ever ran
// (chirag@, 2026-10-07). Their own gates decide; see server.adminMount.test.ts.
import invoicesRouter, { workspaceRouter as invoicesWorkspaceRouter } from "./routes/invoices.js";
import creditNotesAdminRouter, { workspaceRouter as creditNotesWorkspaceRouter } from "./routes/creditNotes.js";
import adminLoyaltyRouter from "./routes/admin.loyalty.js";
import adminWebCheckinRouter from "./routes/admin.webCheckin.js";
import adminPaymentRequestsRouter from "./routes/admin.paymentRequests.js";
import myRewardsRouter from "./routes/myRewards.js";
import { requireInvoiceAccess } from "./middleware/requireInvoiceAccess.js";
import notificationsRouter from "./routes/notifications.js";
import { requireBillingStaff } from "./middleware/requireBillingStaff.js";
import adminTravellersRouter from "./routes/admin.travellers.js";
import adminWorkspaceMembershipsRouter from "./routes/admin.workspaceMemberships.js";
import extractedDocumentsRouter from "./routes/admin.extractedDocuments.js";
import carbonRouter from "./routes/admin.carbon.js";
// Tasks / Reminders
import tasksRouter from "./routes/tasks.js";
// Task Automations (settings)
import taskAutomationsRouter from "./routes/admin.task-automations.js";
import adminPartnerLinksRouter from "./routes/admin.partnerLinks.js";

if (env.DEPLOYMENT_MODE === "plumbox") {
  // KEEP_IN_PLUMBOX — Manual bookings + broad /api/admin routers (Plumtrips Travel).
  // Order matters: manualBookings must precede adminRouter/adminAnalyticsRouter
  // so the broad mounts do not intercept the manual-bookings paths.
  app.use("/api/admin/manual-bookings", requireAuth, requireWorkspace, requireFeature("sbtEnabled"), manualBookingsRouter);
  // HOUSE-staff read access to a CLIENT's saved travellers (Ops viewer +
  // booking-form passenger picker). requireHouse = Plumtrips workspace or
  // SuperAdmin; the router adds requirePermission("manualBookings","READ").
  // The customer's workspace is resolved server-side from :customerId —
  // see routes/admin.travellers.ts. Same interception reason for the
  // position as manual-bookings above.
  app.use("/api/admin/customers", requireAuth, requireWorkspace, requireHouse, adminTravellersRouter);
  // Company switcher Phase 4: add an existing login to another customer
  // company / suspend / remove it. HOUSE ADMIN + SuperAdmin; 404 unless
  // MULTI_WORKSPACE_LOGIN=true (routes/admin.workspaceMemberships.ts).
  app.use("/api/admin/workspace-memberships", requireAuth, requireWorkspace, requireHouse, adminWorkspaceMembershipsRouter);
  // Cross-tenant oversight over extracteddocuments. SuperAdmin-only; the router
  // carries its own requireAuth/requireWorkspace + superAdminOnly guard, and is
  // mounted before the broad /api/admin routers for the same interception
  // reason as manual-bookings above. Deliberately NOT behind
  // requireFeature("sbtEnabled") — it is a platform oversight surface, not a
  // tenant feature, and a real SuperAdmin bypasses that flag anyway.
  app.use("/api/admin/extracted-documents", extractedDocumentsRouter);
  // Carbon Ledger aggregations behind the Sustainability dashboard. Mounted
  // before the broad /api/admin routers for the same interception reason, and
  // carries its own requireAuth/requireWorkspace + admin guard.
  app.use("/api/admin/carbon", carbonRouter);
  // Staff invoices / credit notes: requireBillingStaff (router-level) admits
  // Super Admin, requireAdmin's roles, and HOUSE staff that are not customer /
  // vendor accounts; requirePermission per route then applies the grant.
  app.use("/api/admin/invoices", requireAuth, requireWorkspace, requireFeature("invoicesEnabled"), invoicesRouter);
  app.use("/api/admin/credit-notes", requireAuth, requireWorkspace, requireFeature("invoicesEnabled"), creditNotesAdminRouter);
  // Payment Links (Razorpay, B2B MID) on manual bookings / SENT invoices.
  // Plumtrips staff or Super Admin only; the router applies the
  // manualBookings / invoices grants per subject. Status only — it never
  // changes a booking's or invoice's status.
  app.use("/api/admin/payment-requests", requireAuth, requireWorkspace, adminPaymentRequestsRouter);
  // Loyalty Points admin (staff only): HOUSE here, and the router itself
  // requires the per-person `loyalty` capability — see its header. Before the
  // broad /api/admin routers for the same interception reason as above.
  app.use("/api/admin/loyalty", requireAuth, requireWorkspace, requireHouse, adminLoyaltyRouter);
  // Web check-in Ops queue: HOUSE only; manualBookings READ/WRITE + canAccessBooking inside.
  app.use("/api/admin/web-checkin", requireAuth, requireWorkspace, requireHouse, adminWebCheckinRouter);
  // Plumtrips Rewards client view (loyalty Phase 2): the workspace switch
  // (visibility only), then the client invoice pages' access rule. Scoped by
  // req.workspace.customerId inside — see routes/myRewards.ts.
  app.use("/api/my-rewards", requireAuth, requireWorkspace, requireFeature("loyaltyRewardsEnabled"), requireInvoiceAccess, myRewardsRouter);
  // KEEP_IN_PLUMBOX — Tasks & task automations (Plumtrips Travel ops). Mounted
  // before the broad /api/admin routers for the same interception reason as
  // manual-bookings above: tasksRouter gates per route on requirePermission
  // ("tasks", READ/WRITE/FULL), so CRM reps holding the grant must reach it.
  // taskAutomationsRouter carries its own requireAuth + requireAdmin.
  // requireHouse: tasks are Plumtrips-internal and the router filters by owner,
  // not by workspace — a tenant user holding a tasks grant must never reach it.
  app.use("/api/admin/tasks", requireAuth, requireWorkspace, requireHouse, tasksRouter);
  // Same HOUSE gate: requireAdmin alone admits a tenant admin from another
  // workspace, who could then switch Plumtrips' SYSTEM automations off.
  app.use("/api/admin/task-automations", requireAuth, requireWorkspace, requireHouse, taskAutomationsRouter);
  // Partner lead links (ops): HOUSE here, ADMIN / SUPERADMIN in the router.
  // Before the broad /api/admin routers for the same interception reason.
  app.use("/api/admin/partner-links", requireAuth, requireWorkspace, requireHouse, adminPartnerLinksRouter);
}
// Notification bell — every row is the caller's own (userId-scoped in the
// router). requireBillingStaff is the same door the blanket requireAdmin was,
// plus HOUSE staff, so customer / vendor / tenant non-admins stay refused.
app.use("/api/admin/notifications", requireAuth, requireBillingStaff, notificationsRouter);
if (env.DEPLOYMENT_MODE === "plumbox") {
  // Admin
  app.use("/api/admin", adminRouter);
  app.use("/api/admin", adminAnalyticsRouter);
}
app.use("/api/admin", users);

// Admin — Data export (DPDP Act 2023 compliance)
import adminDataExportRouter from "./routes/admin.dataExport.js";
app.use("/api/admin", adminDataExportRouter);

// Admin — SBT Booking Register (Super-Admin + @plumtrips.com only; exposes
// cross-company supplier cost/margin — guards live inside the router).
import sbtBookingRegisterRouter from "./routes/sbt.bookingRegister.js";
app.use("/api/admin/sbt/booking-register", sbtBookingRegisterRouter);

// Admin — Payment orphans (Razorpay webhook mismatches)
import adminPaymentOrphansRouter from "./routes/admin.paymentOrphans.js";
if (env.DEPLOYMENT_MODE === "plumbox") {
  // KEEP_IN_PLUMBOX — Razorpay payment-orphans console (Plumtrips Travel)
  app.use("/api/admin/payment-orphans", adminPaymentOrphansRouter);
}

// Admin — Session logs (Winston logging + session tracking)
import adminSessionsRouter from "./routes/admin.sessions.js";
app.use("/api/admin/sessions", adminSessionsRouter);

// Ticketing — manual ingest trigger (SUPERADMIN only)
import ticketsAdminRouter from "./routes/tickets.admin.js";
// Ticketing — agent console (list, detail, reply, status, assign, tags)
import ticketsConsoleRouter from "./routes/tickets.console.js";
// Email templates (workspace-scoped, supportTickets permission)
import emailTemplatesRouter from "./routes/emailTemplates.js";
// Reports, Company Settings (admin-only via router-level requireAdmin).
// Staff invoices / credit-notes are mounted above the broad /api/admin routers.
import reportsRouter from "./routes/reports.js";
import companySettingsRouter from "./routes/companySettings.js";
// Billing Permissions (Super Admin grant/revoke + my-access for all users)
import billingPermissionsRouter from "./routes/billingPermissions.js";

if (env.DEPLOYMENT_MODE === "plumbox") {
  // KEEP_IN_PLUMBOX — Travel-specific admin features:
  //   ticketing, email templates, invoices, reports, company settings,
  //   billing permissions (all Plumtrips Travel admin surfaces).
  app.use("/api/admin/tickets", requireAuth, requireWorkspace, requireFeature("ticketsEnabled"), ticketsAdminRouter);
  app.use("/api/admin/tickets", requireAuth, requireWorkspace, requireFeature("ticketsEnabled"), ticketsConsoleRouter);
  app.use("/api/admin/email-templates", emailTemplatesRouter);
  app.use("/api/invoices/workspace", requireAuth, requireWorkspace, requireFeature("invoicesEnabled"), invoicesWorkspaceRouter);
  // Credit Notes — child of the invoice surface; reuse the invoicesEnabled feature flag.
  app.use("/api/credit-notes/workspace", requireAuth, requireWorkspace, requireFeature("invoicesEnabled"), creditNotesWorkspaceRouter);
  app.use("/api/admin/reports", reportsRouter);
  app.use("/api/admin/company-settings", companySettingsRouter);
  app.use("/api/billing-permissions", billingPermissionsRouter);
}

// Unified Permissions (UserPermission model — replaces BillingPermission long-term)
import permissionsRouter from "./routes/permissions.js";
app.use("/api/permissions", permissionsRouter);

// Approvals & booking history
if (env.DEPLOYMENT_MODE === "plumbox") {
  // Email decision links (no login) — request + proposal approval. Under
  // /api/public so workspace scoping skips it; token-bound, single-use.
  app.use("/api/public/approval-links", approvalLinksRouter);
  // One-time action links (travel desk email): server-side token, single-use.
  app.use("/api/public/action-links", actionLinksRouter);
  // SHARED_API — Approvals router (will be exposed via tenant API in Phase 4)
  app.use("/api/approvals", approvalsRouter);
  // KEEP_IN_PLUMBOX — Booking history (Plumtrips Travel-specific outcomes + admin PDFs)
  app.use("/api/approvals", bookingHistory);
  app.use("/api/booking-history", bookingHistory);
}

// Optional
void safeMount("/api/settings", "./routes/settings.js");

// Stubs
app.use("/api/stubs", stubs);

// EOD WhatsApp Report
import eodReportRouter from "./routes/eodReport.js";
if (env.DEPLOYMENT_MODE === "plumbox") {
  // KEEP_IN_PLUMBOX — EOD WhatsApp report (Plumtrips Travel ops)
  app.use("/api/eod-report", eodReportRouter);
}

// CRM Sales Pulse Report (email, multi-time IST). Auth is enforced inside the
// router (requireAuth + requireSuperAdmin).
import crmSalesPulseRouter from "./routes/crmSalesPulse.js";
if (env.DEPLOYMENT_MODE === "plumbox") {
  // KEEP_IN_PLUMBOX — Sales Pulse report (Plumtrips Travel CRM)
  app.use("/api/crm/sales-pulse", crmSalesPulseRouter);
}

// Image proxy
app.use("/api/proxy", proxyRouter);

// Remote Work Presence & Video Collaboration
app.use("/api/activity", activityRoutes);
app.use("/api/presence", requireAuth, requireWorkspace, presenceRoutes);
app.use("/api/meetings", meetingRoutes);

// Sales CRM
if (env.DEPLOYMENT_MODE === "plumbox") {
  // KEEP_IN_PLUMBOX — Sales CRM (Plumtrips Travel)
  app.use("/api/leads", requireAuth, requireWorkspace, requireFeature("crmEnabled"), leadsRouter);
  // PlumConnect inbox API (Slice 4b). HOUSE-only; the router itself 404s
  // unless PLUMCONNECT_ENABLED=true and 403s without a plumconnect grant.
  app.use("/api/plumconnect", requireAuth, requireWorkspace, requireFeature("plumconnectEnabled"), requireHouse, plumconnectRouter);
  app.use("/api/crm/companies", requireAuth, requireWorkspace, requireFeature("crmEnabled"), crmCompaniesRouter);
  app.use("/api/crm/contacts", requireAuth, requireWorkspace, requireFeature("crmEnabled"), crmContactsRouter);
  // Plumtrips Learning Hub — internal training HTML, HOUSE staff only (routes/training.ts).
  // Progress (routes/trainingProgress.ts) is mounted first: the learner's own
  // per-module row, same HOUSE-only gate chain.
  app.use("/api/training/progress", requireAuth, requireWorkspace, requireHouse, trainingProgressRouter);
  // The org-wide completion report (routes/trainingReport.ts): HOUSE here, and
  // the router itself requires the dedicated per-person `trainingReports`
  // capability (not `people`) — see its header.
  app.use("/api/training/report", requireAuth, requireWorkspace, requireHouse, trainingReportRouter);
  app.use("/api/training", requireAuth, requireWorkspace, requireHouse, trainingRouter);
  app.use("/api/opportunities", requireAuth, requireWorkspace, requireFeature("crmEnabled"), opportunitiesRouter);
}

// In-app notifications — mounted above the broad /api/admin routers.

// Plumbox internal chat (SSE + conversations + messages)
import chatRouter from "./routes/chat.js";
app.use("/api/chat", chatRouter);

// ✅ Payroll routes
import payrollSalaryRouter from "./routes/payroll.salary.js";
import payrollRunRouter from "./routes/payroll.run.js";
import payrollPayslipRouter from "./routes/payroll.payslip.js";
import payrollReimbursementsRouter from "./routes/payroll.reimbursements.js";
import payrollDeclarationRouter from "./routes/payroll.declaration.js";
import workspaceSettingsRouter from "./routes/workspace.settings.js";
app.use("/api/payroll/salary", payrollSalaryRouter);
app.use("/api/payroll/runs", payrollRunRouter);
app.use("/api/payroll/payslip", payrollPayslipRouter);
app.use("/api/payroll/reimbursements", payrollReimbursementsRouter);
app.use("/api/payroll/declaration", payrollDeclarationRouter);
app.use("/api/workspace/settings", workspaceSettingsRouter);

// Preview (flight/hotel inventory for approval flow)
if (env.DEPLOYMENT_MODE === "plumbox") {
  // SHARED_API — Preview (will be exposed via tenant API in Phase 4)
  app.use("/api/preview", previewRoutes);
}

// 404
app.use("/api", (_req, res) => {
  return res.status(404).json({ ok: false, message: "API route not found" });
});

// Error handler
app.use(errorHandler);

export default app;

/* ────────────────────────────────────────────────────────────────
 * BOOTSTRAP
 * ──────────────────────────────────────────────────────────────── */
if (process.env.NODE_ENV !== "test" && process.env.VITEST !== "true") {
  (async () => {
    try {
      // ─────────────────────────────────────────────────────────────
      // GLOBAL PROCESS GUARDS
      // whatsapp-web.js / puppeteer can emit late EBUSY/ENOTEMPTY/ENOENT against
      // the EFS-mounted .wwebjs_auth session dir AFTER the awaited call already
      // returned — these surface as unhandledRejection/uncaughtException with no
      // catch site. Swallow ONLY that narrow class (matched on BOTH error code
      // AND a path/message referencing .wwebjs_auth) to keep the WA host alive.
      // Everything else keeps normal semantics: a real uncaughtException still
      // exits(1) so ECS restarts cleanly (a dropped Mongo connection etc. must
      // NOT be eaten).
      const isWwebjsLockError = (err: unknown): boolean => {
        const e = err as any;
        const code = e?.code;
        if (code !== "EBUSY" && code !== "ENOTEMPTY" && code !== "ENOENT") return false;
        const haystack = `${e?.path ?? ""} ${e?.message ?? ""} ${e?.stack ?? ""}`;
        return haystack.includes(".wwebjs_auth");
      };

      process.on("unhandledRejection", (reason: unknown) => {
        if (isWwebjsLockError(reason)) {
          const e = reason as any;
          logger.warn("[WA] Swallowed .wwebjs_auth lock unhandledRejection — process kept alive", {
            code: e?.code,
            path: e?.path,
            message: e?.message,
          });
          return;
        }
        // Non-matching: log loudly, keep current behavior (do not force-exit on
        // unhandled rejections).
        const e = reason as any;
        logger.error("Unhandled promise rejection", {
          message: e?.message ?? String(reason),
          stack: e?.stack,
          name: e?.name,
        });
      });

      process.on("uncaughtException", (err: Error) => {
        if (isWwebjsLockError(err)) {
          const e = err as any;
          logger.warn("[WA] Swallowed .wwebjs_auth lock uncaughtException — process kept alive", {
            code: e?.code,
            path: e?.path,
            message: err?.message,
          });
          return;
        }
        // Non-matching: log loudly and exit so ECS restarts cleanly. Do NOT
        // silently continue — a corrupted process state (dropped Mongo
        // connection, etc.) must not be eaten.
        logger.error("Uncaught exception — exiting(1) for a clean ECS restart", {
          message: err?.message,
          stack: err?.stack,
          name: err?.name,
        });
        process.exit(1);
      });

      await connectDb();

      // Deterministically build the Pluto correctness-critical indexes (the
      // handoff-dedup + tenant-scope guards depend on them) before serving
      // traffic. Log-and-continue — never crashes boot.
      const { ensurePlutoIndexes } = await import("./bootstrap/ensurePlutoIndexes.js");
      await ensurePlutoIndexes().catch((e: unknown) => logger.warn("[PLUTO INDEXES] ensure failed", { e }));

      // Same for the invoice reissue collections, plus a check that logs an
      // error if the reserved-number partial unique index is missing.
      const { ensureInvoiceReissueIndexes } = await import("./bootstrap/ensureInvoiceReissueIndexes.js");
      await ensureInvoiceReissueIndexes().catch((e: unknown) => logger.error("[INVOICE INDEXES] ensure failed", { e }));

      // SBT → Manual Booking link: the one-booking-per-SBT-booking unique
      // index; linking fails closed while it is missing.
      const { ensureSbtManualLinkIndexes } = await import("./bootstrap/ensureSbtManualLinkIndexes.js");
      await ensureSbtManualLinkIndexes().catch((e: unknown) => logger.error("[SBT-LINK INDEX] ensure failed", { e }));

      // Travel Policy: one-draft-per-workspace + versionNumber uniqueness.
      const { ensureTravelPolicyIndexes } = await import("./bootstrap/ensureTravelPolicyIndexes.js");
      await ensureTravelPolicyIndexes().catch((e: unknown) => logger.warn("[TRAVEL POLICY INDEXES] ensure failed", { e }));

      // Web check-in: one open request per booking leg.
      const { ensureWebCheckinIndexes } = await import("./bootstrap/ensureWebCheckinIndexes.js");
      await ensureWebCheckinIndexes().catch((e: unknown) => logger.warn("[WEBCHECKIN INDEXES] ensure failed", { e }));

      // CRM dispositions: seed the default calling pipeline ("Corporate
      // Calling") when the DB has none. The ONLY automatic seed — requests
      // never write it (a missing row answers 503); an existing row is left
      // exactly as stored. Log-and-continue — never crashes boot.
      const { isCrmV2DispositionEnabled } = await import("./config/crmV2.js");
      if (isCrmV2DispositionEnabled()) {
        const { ensureDefaultPipeline } = await import("./services/crmPipelines.js");
        await ensureDefaultPipeline()
          .then((p) => logger.info("[CRM PIPELINE] default disposition pipeline ready", { key: p.key, entries: p.dispositionSet.length }))
          .catch((e: unknown) => logger.error("[CRM PIPELINE] seed failed — disposition routes will answer 503", { e }));
      }

      // WA_HOST=true designates the dedicated WhatsApp host — the always-on
      // Fargate service that owns the single whatsapp-web.js client
      // (clientId "plumtrips-eod"). That host runs ONLY the EOD + Sales Pulse
      // WhatsApp crons; every other cron/worker runs on the primary backend
      // instead, so they never double-fire (duplicate emails, Gmail ingestion,
      // static-data refreshes) across the two always-on hosts.
      const IS_WA_HOST = process.env.WA_HOST === "true";

      // ✅ START EOD WHATSAPP CRON (also self-gated by EOD_CRON_DISABLED)
      const { startEodCron } = await import("./jobs/eodCron.js");
      startEodCron().catch((e: unknown) => logger.error("[EOD] Cron start failed", { e }));

      // ✅ START CRM SALES PULSE CRON (no-op while config.enabled=false, the default)
      const { startSalesPulseCron } = await import("./jobs/crmSalesPulseCron.js");
      startSalesPulseCron().catch((e: unknown) => logger.error("[SalesPulse] Cron start failed", { e }));

      if (!IS_WA_HOST) {
        // 🔥 START BACKGROUND WORKERS (ADDED – SAFE)
        startBackgroundWorkers();

        // ✅ START REPORT SCHEDULER
        const { startReportScheduler } = await import("./jobs/reportScheduler.js");
        startReportScheduler();

        // PLUMBOX-005: Hold-booking voucher deadline reminders (24h + 1h)
        const { startHoldBookingReminderCron } = await import("./jobs/hold-booking-reminder.js");
        startHoldBookingReminderCron();

        /* BUCKET-C-1: TBO static data refresh (15-day spec rule)
         *
         * ── OFF IN LOCAL DEV, AND NOT ONLY FOR TIDINESS ──────────────────
         * .env.development blanks the TBO credentials on purpose ("no TBO
         * calls billed against the real account"), so in dev every call this
         * job makes returns 401 "Access Credentials is incorrect". It cannot
         * succeed, and it is not meant to.
         *
         * What it DOES do is write a HotelCityList_<timestamp>.json trace per
         * country into apps/backend/logs/tbo/ on every boot — and those writes
         * land inside the directory `node --watch` is watching. The watcher
         * restarts the server, boot runs the seed again, which writes more
         * traces, which restarts the server. That is a genuine restart loop:
         * it was observed flapping ~8s apart and reached 93 restarts in one
         * session, during which the backend is intermittently unreachable and
         * the Vite proxy surfaces the refused connections as 500s.
         *
         * Disabled by an env flag rather than a NODE_ENV check, matching the
         * convention already used by EOD_CRON_DISABLED and
         * CRM_SALES_PULSE_DISABLED. Default is ENABLED, so production is
         * unaffected — only an environment that opts out (.env.development
         * does) skips it.
         */
        if (String(process.env.STATIC_DATA_REFRESH_DISABLED || "").toLowerCase() === "true") {
          logger.info("[StaticRefresh] disabled by STATIC_DATA_REFRESH_DISABLED — skipping cron and seed");
        } else {
          const { startStaticDataRefreshCron, seedStaticDataIfEmpty } = await import("./jobs/static-data-refresh.js");
          startStaticDataRefreshCron();
          seedStaticDataIfEmpty().catch((e: unknown) => logger.warn("[StaticRefresh] Seed failed", { e }));
        }

        // BUCKET-C-3: Orphaned PENDING booking cleanup (hourly)
        const { startOrphanPendingCleanupCron } = await import("./jobs/orphan-pending-cleanup.js");
        startOrphanPendingCleanupCron();

        // Travel Spend FU-1: HELD hotel holds past check-in → FAILED in the
        // TravelBooking mirror (source untouched). Daily, 00:20 IST.
        const { startStaleHotelHoldMirrorCron } = await import("./jobs/stale-hotel-hold-mirror.js");
        startStaleHotelHoldMirrorCron();

        // SBT checkout backstop: paid-but-not-booked → refund + ops alert (every 5 min)
        const { startSbtCheckoutSweepCron } = await import("./jobs/sbt-checkout-sweep.js");
        startSbtCheckoutSweepCron();

        // SBT flight cancellations: settle refunds from TBO's figures once TBO completes (every 15 min)
        const { startSbtFlightCancelSweepCron } = await import("./jobs/sbt-flight-cancel-sweep.js");
        startSbtFlightCancelSweepCron();

        // SBT flight bookings vs TBO: cancellations made outside Plumbox (TBO portal / airline),
        // GetBookingDetails only, never refunded on detection (every 30 min; 4 h / 24 h per booking)
        const { startSbtFlightTboSyncCron } = await import("./jobs/sbt-flight-tbo-sync.js");
        startSbtFlightTboSyncCron();

        // SBT Bonton bookings vs Bonton: pending bookings confirmed / refunded, cancellation
        // quotes followed (every 5 min; no-op while SBT_BONTON_ENABLED is off)
        const { startSbtBontonSyncCron } = await import("./jobs/sbt-bonton-sync.js");
        startSbtBontonSyncCron();

        // SBT hotel bookings vs TBO: cancellations made outside Plumbox (TBO portal / hotel) and
        // our own cancels followed to a refund (every 30 min; GetBookingDetail / GetChangeRequestStatus only)
        const { startSbtHotelTboSyncCron } = await import("./jobs/sbt-hotel-tbo-sync.js");
        startSbtHotelTboSyncCron();

        // Stored TBO hotel details (hotel search Stage 2): budgeted, resumable, nightly;
        // never at boot. No-op while SBT_HOTEL_DETAILS_SYNC_ENABLED is off (default).
        const { startHotelDetailsSyncCron } = await import("./jobs/hotel-details-sync.js");
        startHotelDetailsSyncCron();

        // SBT refunds pending over 24 h: one Ops email a day at 10:00 IST, only when there are any
        const { startSbtRefundDigestCron } = await import("./jobs/sbt-refund-digest.js");
        startSbtRefundDigestCron();

        // SBT → Manual Booking link backstop (every 10 min; no-op while the switch is off)
        const { startSbtManualLinkSweepCron } = await import("./jobs/sbt-manual-link-sweep.js");
        startSbtManualLinkSweepCron();

        // Approval flows: reminders for undecided requests/proposals (every 15 min)
        const { startApprovalRemindersCron } = await import("./jobs/approval-reminders.js");
        startApprovalRemindersCron();

        // Automatic ticket / voucher emails (booking emails P1d, every minute). No-op while the
        // global switch (Company Settings) is off or BOOKING_EMAILS_KILL=1.
        const { startBookingEmailSweepCron } = await import("./jobs/booking-email-sweep.js");
        startBookingEmailSweepCron();

        // Approval-flow email outbox: retry failed sends, alert the desk on a permanent failure (every minute)
        const { startEmailOutboxWorker } = await import("./jobs/email-outbox-worker.js");
        startEmailOutboxWorker();

        // TICKETING: Auto-ingest Gmail → tickets (every 60s)
        const { startTicketIngestionCron } = await import("./jobs/ticketIngestionCron.js");
        startTicketIngestionCron();

        // TASKS: Email reminders (due-soon / due-now / overdue) — every 5 min
        const { startTaskReminderCron } = await import("./jobs/taskReminderCron.js");
        startTaskReminderCron();

        // TASKS: Daily digest at 10:00 AM IST
        const { startTaskDigestCron } = await import("./jobs/taskDigestCron.js");
        startTaskDigestCron();

        // VOUCHERS: daily retention at 03:30 IST — deletes nothing unless
        // VOUCHER_RETENTION_ENABLED=true (shipped off)
        const { startVoucherRetentionCron } = await import("./jobs/voucherRetentionCron.js");
        startVoucherRetentionCron();

        // LOYALTY: daily sweep at 02:30 IST — reconciles every loyalty account;
        // the run is claimed per IST date, so only one instance sweeps
        const { startLoyaltySweepCron } = await import("./jobs/loyaltySweepCron.js");
        startLoyaltySweepCron();

        // CSTEP: overdue travel-report reminder, daily at 10:00 IST — sends
        // nothing while CSTEP notifications are dormant; off entirely with
        // CSTEP_REPORT_REMINDER_DISABLED=true
        const { startCstepReportReminderCron } = await import("./jobs/cstep-report-reminder.js");
        startCstepReportReminderCron();
      } else {
        logger.info("[WA-HOST] WA_HOST=true — running EOD + Sales Pulse crons only; all other crons/workers skipped on this host");
      }

      const server = app.listen(env.PORT, () => {
        logger.info("API running", { port: env.PORT });

        // Email decision links (routes/approvalLinks.ts): say which setting
        // signs them — the NAME only, never the value. Read after
        // loadSecrets has merged APP_SECRETS, so a key in the bundle counts.
        const linkSecret = approvalLinkSecretSource();
        if (linkSecret === "none") {
          logger.warn(
            "[approval-links] APPROVAL_LINK_SECRET missing (or equal to JWT_SECRET) — email decision links are disabled; emails will say 'Open Plumbox to decide'",
          );
        } else {
          logger.info(`[approval-links] link secret source: ${linkSecret}`);
        }

        /* ── WARM THE GEO DATABASE ────────────────────────────────────
         * The MaxMind database is fetched lazily, by the FIRST location
         * lookup that needs it (services/location.service.ts →
         * ensureGeoipDatabase). That download is ~70 MB, so on a fresh
         * instance the first few lookups exceed their 1500ms budget and
         * come back `resolver_timeout` — blank. Production shows exactly
         * that after every restart: two blank rows, then real cities.
         *
         * For manual bookings, which are frequent, that costs two rows.
         * For CONSUMER SIGNUP it is worse: registrations are rare enough
         * that a whole cold window can pass with a single signup in it,
         * and that person is then permanently unlocated — the snapshot is
         * taken once and never revisited (models/Consumer.ts).
         *
         * Starting the download here moves the window from "until the
         * first signup arrives, plus download time" to "download time,
         * starting now".
         *
         * ── WHY IT CANNOT BE BAKED INTO THE IMAGE INSTEAD ────────────
         * The build step that would do it (`node dist/services/
         * geoipProvision.js`, last in package.json's build) fails on App
         * Runner because MAXMIND_LICENSE_KEY is a RUNTIME-only variable
         * and the managed runtime has no build-phase env field at all —
         * CodeConfigurationValues offers only RuntimeEnvironmentVariables
         * and RuntimeEnvironmentSecrets. So the runtime download is the
         * only avenue, and this is the earliest safe moment to start it.
         *
         * ── NOT AWAITED, AND THAT IS THE POINT ───────────────────────
         * Inside the listen callback, so the port is ALREADY open and the
         * health check can already pass before this runs. `void` + a
         * swallowing `.catch` so a rejected promise can never become an
         * unhandled rejection — the health check is 10s x 5, and a
         * blocking or throwing boot step is precisely the shape that
         * rolled a previous release back. Failure is already non-fatal
         * inside the provisioner; this catch is the second guard, not the
         * first.
         *
         * ── NEVER SILENT (2026-11-09) ────────────────────────────────
         * This used to be `.catch(() => {})`. With the pinned build aged
         * out, that hid ten weeks of failed downloads. Both outcomes now
         * log; the provisioner adds the HTTP status (key never logged).
         * The background refresh keeps the build current from here on. */
        void ensureGeoipDatabase()
          .then((p) => logger.info(`[geoip] boot warm: database ready at ${p}`))
          .catch((err) =>
            logger.error(
              `[geoip] boot warm FAILED — IP location stays unresolved (geo_db_unavailable) until a retry succeeds: ${err?.message || err}`,
            ),
          );
        startGeoipRefresh();
      });

      const shutdown = async () => {
        logger.info("Gracefully shutting down server...");
        server.close(async () => {
          try {
            const mongoose = await import("mongoose");
            await mongoose.default.disconnect();
            logger.info("MongoDB disconnected on shutdown");
          } catch (e) {
            // ignore disconnect errors during shutdown
          }
          process.exit(0);
        });
      };

      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    } catch (err) {
      logger.error("Failed to start server", { error: err instanceof Error ? err.message : String(err), stack: err instanceof Error ? err.stack : undefined });
      process.exit(1);
    }
  })();
}