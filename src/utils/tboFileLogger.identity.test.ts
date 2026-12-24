// TBO call logs never carry a passport number, DOB or PAN (Travel Clearance
// step 1, 2026-12-24): Book / Ticket / HotelBook send them both ways, and the
// log goes to stdout (CloudWatch) and to files served by GET /sbt/flights/logs.
// Made-up values; the file write is intercepted, nothing touches disk.
import { describe, it, expect, vi, afterEach } from "vitest";

const written = vi.hoisted(() => [] as string[]);
vi.mock("fs/promises", async (orig) => ({
  ...(await orig<any>()),
  mkdir: async () => undefined,
  writeFile: async (_p: string, data: string) => { written.push(String(data)); },
}));

const { logTBOCall } = await import("./tboFileLogger.js");

afterEach(() => { written.length = 0; vi.restoreAllMocks(); });

describe("logTBOCall", () => {
  it("masks passport, DOB and PAN in request and response, on stdout and in the file", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { lines.push(a.map(String).join(" ")); });
    await logTBOCall({
      method: "Book",
      traceId: "trace-test-identity",
      request: { Passengers: [{ FirstName: "Test", PassportNo: "Z1234567", DateOfBirth: "1990-04-12T00:00:00", PAN: "ABCDE1234F", GuardianDetails: { PAN: "ABCDE1234F" } }] },
      response: { Response: { Response: { PNR: "PNR1", FlightItinerary: { Passenger: [{ PassportNo: "Z1234567", DateOfBirth: "1990-04-12T00:00:00" }] } } } },
    });
    const all = [...lines, ...written].join("\n");
    expect(lines.length).toBeGreaterThan(0);
    expect(written.length).toBe(1);
    for (const v of ["Z1234567", "1990-04-12", "ABCDE1234F"]) expect(all).not.toContain(v);
    expect(all).toContain("PNR1"); // the rest of the log is kept
    expect(all).toContain("Test");
  });
});
