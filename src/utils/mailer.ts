import nodemailer, { type Transporter } from "nodemailer";
import logger from "./logger.js";

/**
 * One log line per email, in EVERY environment (production included):
 *   "[mailer] sent" | "[mailer] failed" | "[mailer] skipped"
 * with the template name, recipient DOMAINS only (never an address, never
 * content), the SMTP message id or the error code + a short message, and the
 * duration. Failures are logged at error level, the same path as the app's
 * other errors (winston: App Runner application log + error-%DATE%.log).
 * Exported for the tests.
 */
export const mailLogger = logger.child({ module: "mailer" });

/**
 * Mail categories supported by the system.
 * Used ONLY for selecting the "From" identity.
 */
export type MailKind =
  | "REQUESTS"
  | "APPROVALS"
  | "CONFIRMATIONS"
  | "ONBOARDING"
  | "WELCOME"
  | "NOTIFICATIONS"
  | "DEFAULT";

/**
 * Nodemailer attachment (subset we use)
 */
export type MailAttachment = {
  filename?: string;
  path?: string; // local filesystem path
  content?: any; // Buffer/string/stream
  contentType?: string;
  cid?: string;
  encoding?: string;
};

export type SendMailArgs = {
  to: string | string[];
  subject: string;
  html?: string;
  text?: string;
  cc?: string | string[];
  bcc?: string | string[];
  replyTo?: string;

  // controls FROM selection
  kind?: MailKind;
  /** Which email this is ("auth.forgot-password"), for the log line only. */
  template?: string;
  from?: string;

  // ✅ NEW: attachments passthrough
  attachments?: MailAttachment[];

  // A per-sender SMTP server used INSTEAD of the env transport (CSTEP's own
  // mailbox — services/cstepMailTransport.ts). Absent = the env transport,
  // exactly as before. DISABLE_EMAILS still applies to it.
  smtp?: SmtpOverride;
};

export type SmtpOverride = {
  /** "<owner>:<version>" — a new version for the same owner replaces its transport. */
  cacheKey: string;
  host: string;
  port: number;
  secure: boolean;
  requireTLS: boolean;
  user: string;
  pass: string;
  connectionTimeout: number;
  greetingTimeout: number;
  socketTimeout: number;
};

/* -------------------- Env helpers -------------------- */
function envBool(v: any, def = false) {
  if (v === undefined || v === null) return def;
  const s = String(v).trim().toLowerCase();
  return s === "1" || s === "true" || s === "yes" || s === "y" || s === "on";
}

function envNum(v: any, def: number) {
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

function normKind(k?: string): MailKind {
  const s = String(k || "").trim().toUpperCase();
  if (s === "REQUESTS") return "REQUESTS";
  if (s === "APPROVALS") return "APPROVALS";
  if (s === "CONFIRMATIONS") return "CONFIRMATIONS";
  if (s === "ONBOARDING") return "ONBOARDING";
  if (s === "WELCOME") return "WELCOME";
  if (s === "NOTIFICATIONS") return "NOTIFICATIONS";
  return "DEFAULT";
}

function hasSmtpConfigured() {
  const url = String(process.env.SMTP_URL || "").trim();
  const host = String(process.env.SMTP_HOST || "").trim();
  return Boolean(url || host);
}

/* -------------------- FROM resolution -------------------- */
/**
 * The bare address a mail kind is sent from today ("approvals@…"), without
 * its display name — approval-workflow email level A puts the client's name
 * in front of OUR address (services/approvalWorkflow/sender.ts).
 */
export function mailFromAddress(kind?: MailKind | string): string {
  const raw = pickFrom({ kind } as any);
  const m = raw.match(/<([^>]+)>/);
  return (m ? m[1] : raw).trim();
}

/** The full From header a send with this kind / override goes out with (services/requestEmailLog.ts). */
export function fromHeaderFor(kind?: MailKind | string, from?: string): string {
  return pickFrom({ kind, from } as any);
}

function pickFrom(args: SendMailArgs) {
  // 1️⃣ Explicit override always wins
  if (args.from) return String(args.from).trim();

  // 2️⃣ Global enforced FROM (rare but supported)
  if (process.env.SMTP_FROM) return String(process.env.SMTP_FROM).trim();

  const kind = normKind(args.kind);

  // 3️⃣ Kind-specific identities
  if (kind === "WELCOME" && process.env.MAIL_FROM_WELCOME)
    return String(process.env.MAIL_FROM_WELCOME).trim();

  if (kind === "ONBOARDING" && process.env.MAIL_FROM_ONBOARDING)
    return String(process.env.MAIL_FROM_ONBOARDING).trim();

  if (kind === "REQUESTS" && process.env.MAIL_FROM_REQUESTS)
    return String(process.env.MAIL_FROM_REQUESTS).trim();

  if (kind === "APPROVALS" && process.env.MAIL_FROM_APPROVALS)
    return String(process.env.MAIL_FROM_APPROVALS).trim();

  if (kind === "CONFIRMATIONS" && process.env.MAIL_FROM_CONFIRMATIONS)
    return String(process.env.MAIL_FROM_CONFIRMATIONS).trim();

  if (kind === "NOTIFICATIONS") {
    const raw = String(
      process.env.MAIL_FROM_NOTIFICATIONS ||
      process.env.MAIL_FROM_CONFIRMATIONS ||
      process.env.MAIL_FROM ||
      "Plumtrips <confirmations@plumtrips.com>",
    ).trim();
    const emailMatch = raw.match(/<([^>]+)>/);
    const email = emailMatch ? emailMatch[1] : raw;
    return `Plumtrips Notification <${email}>`;
  }

  // 4️⃣ Safe default (NO no-reply dependency)
  return String(
    process.env.MAIL_FROM || "Plumtrips <confirmations@plumtrips.com>",
  ).trim();
}

/* -------------------- Transport -------------------- */
function makeTransport() {
  // Option A: SMTP_URL
  const smtpUrl = String(process.env.SMTP_URL || "").trim();
  if (smtpUrl) {
    return nodemailer.createTransport(smtpUrl);
  }

  // Option B: host / port / user / pass
  const host = String(process.env.SMTP_HOST || "").trim();
  if (!host) {
    // dev-safe transport (does not actually send)
    return nodemailer.createTransport({ jsonTransport: true });
  }

  const port = envNum(process.env.SMTP_PORT, 587);
  const secure = envBool(process.env.SMTP_SECURE, port === 465);

  const user = String(process.env.SMTP_USER || "").trim();
  const pass = String(process.env.SMTP_PASS || "").trim();

  const requireTLS = envBool(process.env.SMTP_REQUIRE_TLS, false);
  const rejectUnauthorized = envBool(process.env.SMTP_TLS_REJECT_UNAUTHORIZED, true);

  const debug = envBool(process.env.SMTP_DEBUG, false);
  const logger = envBool(process.env.SMTP_LOGGER, false);

  return nodemailer.createTransport({
    host,
    port,
    secure,
    auth: user && pass ? { user, pass } : undefined,
    requireTLS,
    tls: { rejectUnauthorized },
    logger,
    debug,
  });
}

let cachedTransport: Transporter | null = null;

function getTransport() {
  if (!cachedTransport) cachedTransport = makeTransport();
  return cachedTransport;
}

// Override transports, keyed by SmtpOverride.cacheKey. A new version for the
// same owner closes and drops the old one, so a settings change never leaves
// a stale transport (or an old password) behind.
const overrideTransports = new Map<string, Transporter>();

function getOverrideTransport(o: SmtpOverride) {
  const hit = overrideTransports.get(o.cacheKey);
  if (hit) return hit;
  const owner = o.cacheKey.split(":")[0];
  for (const [key, t] of overrideTransports) {
    if (key.split(":")[0] === owner) {
      t.close();
      overrideTransports.delete(key);
    }
  }
  const t = nodemailer.createTransport({
    host: o.host,
    port: o.port,
    secure: o.secure,
    requireTLS: o.requireTLS,
    auth: { user: o.user, pass: o.pass },
    tls: { rejectUnauthorized: true },
    connectionTimeout: o.connectionTimeout,
    greetingTimeout: o.greetingTimeout,
    socketTimeout: o.socketTimeout,
  });
  overrideTransports.set(o.cacheKey, t);
  return t;
}

/* -------------------- Logging (no addresses, no content) -------------------- */
export type MailOutcome = "sent" | "failed" | "skipped";

const ADDRESS_RE = /[^\s<>"'(),;:@]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)/g;

/** The recipient domains of a send ("plumtrips.com"), deduplicated, lower-case. Never a full address. */
export function recipientDomains(...lists: unknown[]): { domains: string[]; recipients: number } {
  const domains = new Set<string>();
  let recipients = 0;
  const visit = (v: unknown) => {
    if (v == null) return;
    if (Array.isArray(v)) return v.forEach(visit);
    const s = typeof v === "object" ? String((v as any).address ?? "") : String(v);
    for (const m of s.matchAll(ADDRESS_RE)) {
      recipients += 1;
      domains.add(m[1].toLowerCase());
    }
  };
  lists.forEach(visit);
  return { domains: [...domains], recipients };
}

/** An error message with every address reduced to its domain ("*@example.com"), cut to 200 chars. */
export function redactAddresses(s: string): string {
  const out = String(s ?? "").replace(ADDRESS_RE, (_m, domain) => `*@${domain}`);
  return out.length > 200 ? `${out.slice(0, 197)}...` : out;
}

function logOutcome(
  outcome: MailOutcome,
  args: SendMailArgs,
  startedAt: number,
  extra: Record<string, unknown>,
) {
  const { domains, recipients } = recipientDomains(args.to, args.cc, args.bcc);
  const fields = {
    result: outcome,
    template: args.template || `untagged:${normKind(args.kind).toLowerCase()}`,
    kind: normKind(args.kind),
    transport: args.smtp ? "override" : "env",
    domains,
    recipients,
    attachments: Array.isArray(args.attachments) ? args.attachments.length : 0,
    ms: Date.now() - startedAt,
    ...extra,
  };
  try {
    if (outcome === "failed") mailLogger.error(`[mailer] failed`, fields);
    else mailLogger.info(`[mailer] ${outcome}`, fields);
  } catch {
    /* logging never breaks a send */
  }
}

function errorFields(err: any): Record<string, unknown> {
  return {
    code: err?.code ? String(err.code) : "UNKNOWN",
    ...(err?.responseCode ? { responseCode: Number(err.responseCode) } : {}),
    error: redactAddresses(String(err?.message || err || "Unknown mail error")),
  };
}

/* -------------------- Public API -------------------- */
export async function sendMail(args: SendMailArgs) {
  const startedAt = Date.now();

  // 🔒 Safety: prevent blank emails
  if (!args.html && !args.text) {
    logOutcome("failed", args, startedAt, { code: "EMPTY_CONTENT", error: "sendMail requires html or text content" });
    throw new Error("sendMail requires html or text content");
  }

  const from = pickFrom(args);

  // 🛑 Kill switch
  if (envBool(process.env.DISABLE_EMAILS, false)) {
    logOutcome("skipped", args, startedAt, { reason: "DISABLE_EMAILS" });
    return { ok: true, skipped: true };
  }

  // 🚫 SMTP not configured (the env transport only — an override is its own config)
  if (!args.smtp && !hasSmtpConfigured()) {
    if (process.env.NODE_ENV !== "production") {
      logOutcome("skipped", args, startedAt, { reason: "SMTP_NOT_CONFIGURED" });
      return { ok: true, skipped: true };
    }
    logOutcome("failed", args, startedAt, { code: "SMTP_NOT_CONFIGURED", error: "SMTP not configured" });
    return { ok: false, error: "SMTP not configured" };
  }

  let transporter: Transporter;
  try {
    transporter = args.smtp ? getOverrideTransport(args.smtp) : getTransport();
  } catch (err: any) {
    logOutcome("failed", args, startedAt, errorFields(err));
    throw err;
  }

  try {
    const info = await transporter.sendMail({
      from,
      to: args.to,
      subject: args.subject,
      html: args.html,
      text: args.text,
      cc: args.cc,
      bcc: args.bcc,
      replyTo: args.replyTo,

      // ✅ NEW: pass attachments through to nodemailer
      attachments:
        Array.isArray(args.attachments) && args.attachments.length
          ? args.attachments
          : undefined,
    });

    logOutcome("sent", args, startedAt, {
      messageId: (info as any)?.messageId,
      accepted: Array.isArray((info as any)?.accepted) ? (info as any).accepted.length : undefined,
      rejected: Array.isArray((info as any)?.rejected) ? (info as any).rejected.length : undefined,
    });

    return { ok: true, messageId: (info as any)?.messageId };
  } catch (err: any) {
    const msg = String(err?.message || err || "Unknown mail error");
    logOutcome("failed", args, startedAt, errorFields(err));
    return { ok: false, error: msg };
  }
}
