// apps/backend/src/services/tbo.flight.resendGuard.test.ts
//
// post()'s login-error resend (services/tbo.flight.service.ts). Incidents
// 2026-12-17 and 2026-12-23: IndiGo refused a Ticket with ErrorCode 2
// ("Request rejected. Try again in N seconds"). post() read ErrorCode 2 as bad
// credentials, logged in again and RESENT the Ticket, and TBO answered
// ErrorCode 5 "Your session (TraceId) is expired". That answer hid IndiGo's
// reason, and the resend could have booked twice.
//
//   - A booking call (Ticket, Book, …) is never resent: TBO's reply comes back as it is.
//   - A read call (FareQuote, SSR, Search) gets a new token and ONE resend, only
//     on a genuine login error: ErrorCode 6, or ErrorCode 2 whose message says
//     the token / credentials are invalid.
//
// Real: the TBO flight service's post(), ticketLCC, getFareQuote, releasePNR.
// Stubbed: the TBO token (counted), fetch (every call recorded), the file logger.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

delete process.env.TBO_ENV;

const auth = vi.hoisted(() => {
  let n = 0;
  return {
    getTBOToken: vi.fn(async (opts?: { forceRefresh?: boolean }) => (opts?.forceRefresh ? `TOKEN-${++n}` : "TOKEN-0")),
    clearTBOToken: vi.fn(() => {}),
    getTokenAcquiredAt: () => new Date(),
    reset: () => { n = 0; },
  };
});
vi.mock("./tbo.auth.service.js", () => auth);
vi.mock("../utils/tboFileLogger.js", () => ({ logTBOCall: () => {}, listTBOLogs: () => [], readTBOLog: () => null }));

const { ticketLCC, getFareQuote, releasePNR, isTboLoginError, TBO_BOOKING_METHODS } = await import("./tbo.flight.service.js");

const INDIGO = "Error from supplier: Request rejected.  Try again in 23.86 seconds.Indigo Booking Failed.";
const SESSION_EXPIRED = { ResponseStatus: 4, Error: { ErrorCode: 5, ErrorMessage: "Your session (TraceId) is expired." } };

let calls: Array<{ path: string; body: any }> = [];
/** Each TBO call answers with the next reply; the last one repeats. */
function stubTbo(...replies: object[]) {
  vi.stubGlobal("fetch", async (url: any, init?: any) => {
    const path = new URL(String(url)).pathname.replace(/^.*\//, "/");
    calls.push({ path, body: JSON.parse(String(init?.body || "{}")) });
    const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
    return new Response(JSON.stringify({ Response: reply }), { status: 200 });
  });
}
const failed = (ErrorCode: number, ErrorMessage: string) => ({ ResponseStatus: 2, Error: { ErrorCode, ErrorMessage } });

const lead = { Title: "Mr", FirstName: "Asha", LastName: "Rao", PaxType: 1, Gender: 1, IsLeadPax: true, ContactNo: "9000000001", Email: "a@test" };
const ticket = () => ticketLCC({ TraceId: "T-1", ResultIndex: "OB1", Passengers: [lead] }) as Promise<any>;

beforeEach(() => {
  calls = [];
  auth.getTBOToken.mockClear();
  auth.clearTBOToken.mockClear();
  auth.reset();
});
afterEach(() => vi.unstubAllGlobals());

describe("isTboLoginError", () => {
  it("ErrorCode 6 is a login error", () => {
    expect(isTboLoginError({ Response: failed(6, "Invalid Token") })).toBe(true);
  });
  it("ErrorCode 2 counts only when its message says token / credentials", () => {
    expect(isTboLoginError({ Response: failed(2, "Invalid TokenId") })).toBe(true);
    expect(isTboLoginError({ Response: failed(2, "InvalidCredentials") })).toBe(true);
    expect(isTboLoginError({ Response: failed(2, "Token is expired") })).toBe(true);
    expect(isTboLoginError({ Response: failed(2, INDIGO) })).toBe(false);
    expect(isTboLoginError({ Response: failed(2, "Invalid Request Id") })).toBe(false);
    expect(isTboLoginError({ Response: failed(2, "Booking failed") })).toBe(false);
  });
  it("other codes are not: 5 (TraceId expired), 3 (invalid meal), success", () => {
    expect(isTboLoginError({ Response: SESSION_EXPIRED })).toBe(false);
    expect(isTboLoginError({ Response: failed(3, "Invalid Meal Data") })).toBe(false);
    expect(isTboLoginError({ Response: { ResponseStatus: 1, Error: { ErrorCode: 0, ErrorMessage: "" } } })).toBe(false);
    expect(isTboLoginError(null)).toBe(false);
  });
  it("every call that creates or changes a booking is on the no-resend list", () => {
    for (const m of ["Book", "Ticket", "SendChangeRequest", "ReleasePNRRequest", "TicketReIssue"]) expect(TBO_BOOKING_METHODS.has(m)).toBe(true);
    for (const m of ["Search", "FareQuote", "SSR", "FareRule", "GetBookingDetails"]) expect(TBO_BOOKING_METHODS.has(m)).toBe(false);
  });
});

describe("booking calls are never resent", () => {
  it("Ticket refused by IndiGo (ErrorCode 2): ONE call, no new login, IndiGo's message comes back", async () => {
    stubTbo(failed(2, INDIGO), SESSION_EXPIRED);
    const r = await ticket();
    expect(calls.map((c) => c.path)).toEqual(["/Ticket"]);
    expect(auth.clearTBOToken).not.toHaveBeenCalled();
    expect(auth.getTBOToken).not.toHaveBeenCalledWith({ forceRefresh: true });
    expect(r.Response.Error.ErrorCode).toBe(2);
    expect(r.Response.Error.ErrorMessage).toBe(INDIGO);
  });

  it("Ticket with a genuine login error (ErrorCode 6): token cleared for the next call, Ticket NOT resent", async () => {
    stubTbo(failed(6, "Invalid Token"), { ResponseStatus: 1 });
    const r = await ticket();
    expect(calls.map((c) => c.path)).toEqual(["/Ticket"]);
    expect(auth.clearTBOToken).toHaveBeenCalledTimes(1);
    expect(auth.getTBOToken).not.toHaveBeenCalledWith({ forceRefresh: true });
    expect(r.Response.Error.ErrorCode).toBe(6);
  });

  it("ReleasePNRRequest is not resent either", async () => {
    stubTbo(failed(6, "Invalid Token"), { ResponseStatus: 1 });
    await releasePNR({ BookingId: 1, PNR: "ABC123" } as any);
    expect(calls.map((c) => c.path)).toEqual(["/ReleasePNRRequest"]);
  });
});

describe("read calls keep the token refresh", () => {
  it("FareQuote with ErrorCode 6: new token, resent ONCE with it", async () => {
    stubTbo(failed(6, "Invalid Token"), { ResponseStatus: 1, TraceId: "T-1" });
    const r: any = await getFareQuote({ TraceId: "T-1", ResultIndex: "OB1" });
    expect(calls.map((c) => c.path)).toEqual(["/FareQuote", "/FareQuote"]);
    expect(calls[0].body.TokenId).toBe("TOKEN-0");
    expect(calls[1].body.TokenId).toBe("TOKEN-1");
    expect(auth.clearTBOToken).toHaveBeenCalledTimes(1);
    expect(r.Response.ResponseStatus).toBe(1);
  });

  it("FareQuote with ErrorCode 2 \"Invalid TokenId\": refreshed and resent once", async () => {
    stubTbo(failed(2, "Invalid TokenId"), { ResponseStatus: 1 });
    await getFareQuote({ TraceId: "T-1", ResultIndex: "OB1" });
    expect(calls).toHaveLength(2);
    expect(calls[1].body.TokenId).toBe("TOKEN-1");
  });

  it("a second login error after the resend is returned, not resent again", async () => {
    stubTbo(failed(6, "Invalid Token"), failed(6, "Invalid Token"));
    const r: any = await getFareQuote({ TraceId: "T-1", ResultIndex: "OB1" });
    expect(calls).toHaveLength(2);
    expect(r.Response.Error.ErrorCode).toBe(6);
  });

  it("FareQuote with an ordinary ErrorCode 2 (not a login error): no new login, no resend", async () => {
    stubTbo(failed(2, "Fare not available"), { ResponseStatus: 1 });
    const r: any = await getFareQuote({ TraceId: "T-1", ResultIndex: "OB1" });
    expect(calls).toHaveLength(1);
    expect(auth.clearTBOToken).not.toHaveBeenCalled();
    expect(r.Response.Error.ErrorMessage).toBe("Fare not available");
  });
});
