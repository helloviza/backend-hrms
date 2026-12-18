// Bonton ErrorCode → what it means for the customer's money.
//
// Every code in Bonton's Error Codes page is mapped. Two moments matter:
//
//  BEFORE money (search, fare rules, fare quote, SSR, checkout's float check):
//    the request is refused with a clear message; nothing is charged.
//
//  AT BOOK (after payment), one of:
//    FAILED    Bonton did not book — nothing was booked, the leg is REFUNDED
//    PENDING   BOOK001: an identical booking is already being processed —
//              never a second book; follow it with retrieve
//    UNCERTAIN the outcome is unknown (timeout, supplier error, system error,
//              wallet deduction failure) — NEEDS_OPS, never refunded blind
//
// Codes Bonton may add later fall to UNCERTAIN at book (safe) and to
// "unavailable" before money (safe).

type AnyObj = Record<string, any>;

export class BontonError extends Error {
  code: string;
  httpStatus?: number;
  network: boolean;
  timedOut: boolean;
  op?: string;
  retryAfter?: string;
  /** The code Bonton itself sent, when `code` was set by us (e.g. read from data.err). */
  supplierCode?: string;
  constructor(message: string, o: { code: string; httpStatus?: number; network?: boolean; timedOut?: boolean; op?: string; retryAfter?: string; supplierCode?: string }) {
    super(message);
    this.name = "BontonError";
    this.code = o.code;
    this.httpStatus = o.httpStatus;
    this.network = o.network === true;
    this.timedOut = o.timedOut === true;
    this.op = o.op;
    this.retryAfter = o.retryAfter;
    this.supplierCode = o.supplierCode;
  }
}

export const isBontonError = (e: unknown): e is BontonError => e instanceof BontonError;

/** Every documented code, with its category (Bonton's Error Codes page). */
export const BONTON_ERROR_CODES: Record<string, string> = {
  AUTH001: "API key not found or not active",
  AUTH002: "Secret key does not match",
  AUTH003: "Token past its 24-hour validity",
  AUTH004: "Authorization header missing or invalid",
  AUTH005: "Request IP not in the partner's allowed IP list",
  AUTH006: "Partner account inactive or blocked",
  AUTH007: "Request host/domain not in the allowed list",
  AUTH008: "Endpoint not exposed on the public flight API host",
  REQ001: "Mandatory field missing",
  REQ002: "Field value has the wrong type, format or enum value",
  REQ003: "Request body malformed",
  SRCH001: "No flights found",
  SRCH002: "Invalid search parameters",
  QUOTE001: "Fare no longer available",
  QUOTE002: "Fare price changed",
  QUOTE003: "Requested seat count unavailable",
  BOOK001: "Identical booking already being processed",
  BOOK002: "Booking validation failed",
  BOOK003: "Airline rejected the booking",
  WALLET001: "Insufficient supplier wallet balance",
  WALLET002: "Wallet lock or deduction failed during booking",
  AMND001: "Booking or amendment type not eligible",
  AMND002: "Amendment processing failed",
  SUP001: "Airline supplier error or unexpected response",
  SUP002: "Airline supplier timeout",
  SYS001: "Unhandled exception at the supplier",
  SYS002: "Downstream service temporarily unavailable",
};

/* ───────────────────────── before money ───────────────────────── */

export interface Refusal { status: number; code: string; error: string }

/** Customer-safe refusal for a failure before any money moved. Never names the supplier. */
export function refusalBeforeMoney(err: unknown): Refusal {
  const code = isBontonError(err) ? err.code : "";
  switch (code) {
    case "QUOTE001":
    case "QUOTE003":
    case "SRCH001":
      return { status: 410, code: "FARE_EXPIRED", error: "This fare is no longer available. Please search again; nothing has been charged." };
    case "QUOTE002":
      return { status: 409, code: "FARE_CHANGED", error: "The fare has changed. Please search again for the latest fare; nothing has been charged." };
    case "REQ001":
    case "REQ002":
    case "REQ003":
    case "SRCH002":
      return { status: 400, code: "REQUEST_INVALID", error: "Some trip details were not accepted. Please check them and search again." };
    default:
      // AUTH*, SYS*, SUP*, WALLET*, timeouts, network: our side or theirs is down.
      return { status: 503, code: "FARE_UNAVAILABLE", error: "This fare can't be booked right now. Please choose another flight or try again shortly; nothing has been charged." };
  }
}

/* ───────────────────────── at book ───────────────────────── */

export type BookFailureClass = "FAILED" | "PENDING" | "UNCERTAIN";

/**
 * A book call that threw: did Bonton book or not?
 *  - FAILED only when Bonton positively refused BEFORE booking anything:
 *    auth / request validation / fare / booking validation / airline rejection
 *    / insufficient float.
 *  - PENDING for BOOK001 (already being processed): retrieve, never re-book.
 *  - UNCERTAIN for everything else (timeouts, network errors, SUP*, SYS*,
 *    WALLET002, unknown codes, a 5xx without a code).
 */
export function classifyBookError(err: unknown): { cls: BookFailureClass; code: string; reason: string } {
  if (!isBontonError(err)) return { cls: "UNCERTAIN", code: "UNKNOWN", reason: "Supplier error (no answer)" };
  const code = err.code;
  // Reasons can reach a customer's screen: they never name the supplier.
  const reason = BONTON_ERROR_CODES[code] ? `${BONTON_ERROR_CODES[code]} (${code})` : `Supplier error (${code})`;
  if (code === "BOOK001") return { cls: "PENDING", code, reason };
  if (err.network || err.timedOut) return { cls: "UNCERTAIN", code, reason };
  if (/^AUTH00[1-8]$/.test(code) || /^REQ00[1-3]$/.test(code) || /^QUOTE00[1-3]$/.test(code)
    || code === "BOOK002" || code === "BOOK003" || code === "WALLET001" || code === "TEST_MODE_SUPPLIER_BLOCKED"
    || code === "NOT_CONFIGURED" || code === "HTTP_400" || code === "HTTP_403" || code === "HTTP_429") {
    return { cls: "FAILED", code, reason };
  }
  return { cls: "UNCERTAIN", code, reason };
}

/** Refund failure code (SBTPayment.failureCode) for a FAILED book. */
export function failureCodeOf(code: string): string {
  return /^QUOTE00[12]$/.test(code) ? "FARE_CHANGED" : "SUPPLIER_FAILED";
}

/* ───────────────────────── statuses read with retrieve ───────────────────────── */

export type BookingState = "CONFIRMED" | "FAILED" | "PENDING" | "CANCELLED" | "UNKNOWN";

/**
 * A retrieved booking's `status` (Bonton documents only "Confirmed"):
 * confirmed with a PNR → CONFIRMED; failed / rejected → FAILED; cancelled →
 * CANCELLED; in progress words → PENDING; anything else UNKNOWN (logged by
 * the caller, treated as pending — never refunded on a guess).
 */
export function bookingStateOf(b: AnyObj | null | undefined): BookingState {
  if (!b) return "UNKNOWN";
  const s = String(b.status ?? "").trim().toLowerCase();
  if (!s) return "UNKNOWN";
  if (/cancel/.test(s)) return "CANCELLED";
  if (/fail|reject|declin|unsuccess|not confirmed/.test(s)) return "FAILED";
  if (/confirm|ticket|success|booked|complete/.test(s)) return String(b.pnr || b.gdsPnr || "").trim() ? "CONFIRMED" : "PENDING";
  if (/pend|process|progress|hold|queue|initiat|await|wait/.test(s)) return "PENDING";
  return "UNKNOWN";
}

export type AmendmentState = "QUOTED" | "IN_PROGRESS" | "COMPLETED" | "REJECTED" | "WITHDRAWN" | "UNKNOWN";

/** An amendment's `amsts` (documented: "Quotation Received", "Pending", "Cancelled"). */
export function amendmentStateOf(a: AnyObj | null | undefined): AmendmentState {
  const s = String(a?.amsts ?? "").trim().toLowerCase();
  if (!s) return "UNKNOWN";
  if (/quot/.test(s)) return "QUOTED";
  if (/reject|declin|fail/.test(s)) return "REJECTED";
  if (/cancel|withdraw/.test(s)) return "WITHDRAWN";
  if (/complet|refund|closed|done|success|process(ed)?$|approved/.test(s) && !/pend|progress/.test(s)) return "COMPLETED";
  if (/pend|progress|raised|open|submit|accept|initiat|await/.test(s)) return "IN_PROGRESS";
  return "UNKNOWN";
}
