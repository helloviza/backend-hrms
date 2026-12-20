// Every email gets ONE log line in every environment (production included):
// sent / failed / skipped, its template, recipient DOMAINS only, the message
// id or error code, and the duration. Never an address, never content.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const transport = vi.hoisted(() => ({ sendMail: vi.fn() }));
vi.mock("nodemailer", () => ({
  default: { createTransport: vi.fn(() => ({ sendMail: transport.sendMail, close: vi.fn() })) },
}));

import { sendMail, mailLogger, recipientDomains, redactAddresses } from "./mailer.js";

const ADDRESSES = ["alice@example.com", "bob@corp.test", "carol@example.com"];
const SECRET_BODY = "reset-link-token-abc123";

let info: ReturnType<typeof vi.spyOn>;
let error: ReturnType<typeof vi.spyOn>;
const saved = { ...process.env };

beforeEach(() => {
  process.env.SMTP_HOST = "smtp.test.invalid";
  delete process.env.SMTP_URL;
  delete process.env.DISABLE_EMAILS;
  transport.sendMail.mockReset();
  info = vi.spyOn(mailLogger, "info").mockImplementation(() => mailLogger);
  error = vi.spyOn(mailLogger, "error").mockImplementation(() => mailLogger);
});
afterEach(() => {
  process.env = { ...saved };
  vi.restoreAllMocks();
});

/** Everything that was logged, as one string. */
const logged = () => JSON.stringify([...info.mock.calls, ...error.mock.calls]);

function expectNoAddressOrContent() {
  const all = logged();
  for (const a of ADDRESSES) expect(all).not.toContain(a);
  expect(all).not.toContain("alice@");
  expect(all).not.toContain(SECRET_BODY);
  expect(all).not.toContain("Reset your password");
}

const mail = (over: Record<string, any> = {}) => ({
  to: ["Alice <alice@example.com>", "bob@corp.test"],
  cc: "carol@example.com",
  subject: "Reset your password",
  html: `<a href="https://x/${SECRET_BODY}">link</a>`,
  kind: "CONFIRMATIONS" as const,
  template: "auth.forgot-password",
  ...over,
});

describe("sendMail log line", () => {
  it("sent: one info line with template, domains, message id and duration", async () => {
    transport.sendMail.mockResolvedValue({
      messageId: "<m-1@plumtrips.com>",
      accepted: ADDRESSES,
      rejected: [],
    });
    const r = await sendMail(mail());
    expect(r).toEqual({ ok: true, messageId: "<m-1@plumtrips.com>" });

    expect(error).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledTimes(1);
    const [msg, f] = info.mock.calls[0] as [string, any];
    expect(msg).toBe("[mailer] sent");
    expect(f).toMatchObject({
      result: "sent",
      template: "auth.forgot-password",
      kind: "CONFIRMATIONS",
      transport: "env",
      domains: ["example.com", "corp.test"],
      recipients: 3,
      messageId: "<m-1@plumtrips.com>",
      accepted: 3,
      rejected: 0,
    });
    expect(typeof f.ms).toBe("number");
    expectNoAddressOrContent();
  });

  it("failed: one ERROR line with code, SMTP response code and a redacted short message; result unchanged", async () => {
    const err: any = new Error("Can't send mail - all recipients were rejected: 550 5.1.1 <alice@example.com>: Recipient address rejected");
    err.code = "EENVELOPE";
    err.responseCode = 550;
    transport.sendMail.mockRejectedValue(err);

    const r = await sendMail(mail());
    // the caller still gets exactly what it got before
    expect(r).toEqual({ ok: false, error: err.message });

    expect(info).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
    const [msg, f] = error.mock.calls[0] as [string, any];
    expect(msg).toBe("[mailer] failed");
    expect(f).toMatchObject({
      result: "failed",
      template: "auth.forgot-password",
      code: "EENVELOPE",
      responseCode: 550,
      domains: ["example.com", "corp.test"],
    });
    expect(f.error).toContain("*@example.com");
    expect(f.error.length).toBeLessThanOrEqual(200);
    expectNoAddressOrContent();
  });

  it("skipped (DISABLE_EMAILS): an info line, also in production", async () => {
    process.env.DISABLE_EMAILS = "1";
    process.env.NODE_ENV = "production";
    const r = await sendMail(mail());
    expect(r).toEqual({ ok: true, skipped: true });
    expect(transport.sendMail).not.toHaveBeenCalled();
    const [msg, f] = info.mock.calls[0] as [string, any];
    expect(msg).toBe("[mailer] skipped");
    expect(f).toMatchObject({ result: "skipped", reason: "DISABLE_EMAILS", template: "auth.forgot-password" });
    expectNoAddressOrContent();
  });

  it("no SMTP: skipped outside production, FAILED (error) in production", async () => {
    delete process.env.SMTP_HOST;
    expect(await sendMail(mail())).toEqual({ ok: true, skipped: true });
    expect((info.mock.calls[0] as any)[1]).toMatchObject({ result: "skipped", reason: "SMTP_NOT_CONFIGURED" });

    process.env.NODE_ENV = "production";
    expect(await sendMail(mail())).toEqual({ ok: false, error: "SMTP not configured" });
    expect((error.mock.calls[0] as any)[1]).toMatchObject({ result: "failed", code: "SMTP_NOT_CONFIGURED" });
    expectNoAddressOrContent();
  });

  it("empty content: logged as failed, still throws", async () => {
    await expect(sendMail(mail({ html: undefined, text: undefined }))).rejects.toThrow("requires html or text");
    expect((error.mock.calls[0] as any)[1]).toMatchObject({ result: "failed", code: "EMPTY_CONTENT" });
  });

  it("a send without a template is labelled by its kind", async () => {
    transport.sendMail.mockResolvedValue({ messageId: "<m-2@x>" });
    await sendMail(mail({ template: undefined, kind: "APPROVALS" }));
    expect((info.mock.calls[0] as any)[1].template).toBe("untagged:approvals");
  });

  it("a logger that throws never breaks the send", async () => {
    info.mockImplementation(() => {
      throw new Error("log sink down");
    });
    transport.sendMail.mockResolvedValue({ messageId: "<m-3@x>" });
    expect(await sendMail(mail())).toEqual({ ok: true, messageId: "<m-3@x>" });
  });
});

describe("recipientDomains / redactAddresses", () => {
  it("reads every address form, returns domains only", () => {
    expect(
      recipientDomains("A <a@Example.com>, b@x.org", ["c@example.com"], { address: "d@y.in" }, undefined),
    ).toEqual({ domains: ["example.com", "x.org", "y.in"], recipients: 4 });
  });
  it("reduces every address in a message to its domain and caps the length", () => {
    expect(redactAddresses("550 <john.doe+x@mail.example.com> rejected")).toBe("550 <*@mail.example.com> rejected");
    expect(redactAddresses("x".repeat(500)).length).toBe(200);
  });
});
