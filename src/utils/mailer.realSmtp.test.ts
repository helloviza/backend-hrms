// The real nodemailer against an SMTP port that refuses the connection: the
// failure is an ERROR log line with nodemailer's own error code, no address.
import { describe, it, expect, vi, afterEach } from "vitest";
import { sendMail, mailLogger } from "./mailer.js";

const saved = { ...process.env };
afterEach(() => {
  process.env = { ...saved };
  vi.restoreAllMocks();
});

describe("sendMail with a real, unreachable SMTP server", () => {
  it("returns ok:false and logs one error line with the connection error code", async () => {
    process.env.SMTP_HOST = "127.0.0.1";
    process.env.SMTP_PORT = "1";
    delete process.env.SMTP_URL;
    delete process.env.DISABLE_EMAILS;
    const error = vi.spyOn(mailLogger, "error").mockImplementation(() => mailLogger);

    const r: any = await sendMail({
      to: "someone@example.com",
      subject: "s",
      text: "t",
      kind: "CONFIRMATIONS",
      template: "test.real-smtp",
    });

    expect(r.ok).toBe(false);
    expect(error).toHaveBeenCalledTimes(1);
    const [msg, f] = error.mock.calls[0] as [string, any];
    expect(msg).toBe("[mailer] failed");
    expect(f).toMatchObject({ result: "failed", template: "test.real-smtp", domains: ["example.com"] });
    expect(["ESOCKET", "ECONNECTION"]).toContain(f.code);
    expect(JSON.stringify(error.mock.calls)).not.toContain("someone@");
  }, 20_000);
});
