// Pins the scope of the WAF body-injection exception (infra/waf/
// body-injection-exception.mjs → plumtrips-backend-waf rule
// BlockBodyInjectionExceptCstepUploads). MB-2611-0321: a genuine e-ticket PDF
// tripped GenericLFI_Body and every upload was blocked before the API.
//
// The exception must cover exactly the authenticated multipart upload routes,
// and nothing else: not other manual-booking routes, not other admin routes,
// not look-alike paths.
import { describe, it, expect } from "vitest";
// @ts-ignore — plain .mjs shared with the apply script, outside src/
import * as waf from "../../../../infra/waf/body-injection-exception.mjs";

const exempt = new RegExp(waf.EXEMPT_UPLOAD_PATH_REGEX);
const ID = "6afeed99c9cb6a55f7b5f80d";

describe("WAF body-injection exception — scope", () => {
  it("covers the manual-booking ticket/voucher upload route and extract-preview", () => {
    expect(exempt.test(`/api/admin/manual-bookings/${ID}/attachments`)).toBe(true);
    expect(exempt.test("/api/admin/manual-bookings/extract-preview")).toBe(true);
  });

  it("still covers every CSTEP upload path it covered before", () => {
    for (const p of [
      "/api/cstep/requests/r1/report/legs/l1/attachment",
      "/api/cstep/requests/r1/report/legs/l1/travel-proof",
      "/api/cstep/requests/r1/arrangements",
      "/api/cstep/requests/r1/arrangements/a1/attachment",
      "/api/cstep/requests/r1/settlement/lines",
      "/api/cstep/attachments/staging",
      "/api/cstep/vendors/import/preview",
      "/api/cstep/reimbursements/import/commit",
    ]) expect(exempt.test(p), p).toBe(true);
  });

  it("does not cover any other manual-booking route (JSON bodies stay fully inspected)", () => {
    for (const p of [
      `/api/admin/manual-bookings/${ID}`,
      "/api/admin/manual-bookings",
      "/api/admin/manual-bookings/enquiry",
      "/api/admin/manual-bookings/import",
      `/api/admin/manual-bookings/${ID}/attachments/6b1d93c7a6f72380a9ba57fd`,
      `/api/admin/manual-bookings/${ID}/cancel`,
      `/api/admin/manual-bookings/${ID}/move-client`,
      "/api/admin/manual-bookings/markup-analysis",
    ]) expect(exempt.test(p), p).toBe(false);
  });

  it("does not match look-alikes: other ids, prefixes, suffixes, traversal, other modules", () => {
    for (const p of [
      "/api/admin/manual-bookings/not-an-object-id/attachments",
      "/api/admin/manual-bookings/../users/attachments",
      `/api/admin/manual-bookings/${ID}/attachments/`,
      `/api/admin/manual-bookings/${ID}/attachmentsX`,
      `/x/api/admin/manual-bookings/${ID}/attachments`,
      "/api/admin/manual-bookings/extract-preview/x",
      "/api/admin/users",
      "/api/approvals/requests",
      "/api/expenses/upload",
    ]) expect(exempt.test(p), p).toBe(false);
  });

  it("the block reply is a readable JSON 403 the staff app may read", () => {
    const body = JSON.parse(waf.BLOCKED_BODY);
    expect(body.code).toBe("WAF_BLOCKED");
    expect(body.error).toMatch(/^Blocked by firewall \(HTTP 403\)/);
    const r = waf.BLOCK_ACTION.Block.CustomResponse;
    expect(r.ResponseCode).toBe(403);
    expect(r.CustomResponseBodyKey).toBe(waf.BLOCKED_BODY_KEY);
    const h = Object.fromEntries(r.ResponseHeaders.map((x: any) => [x.Name, x.Value]));
    expect(h["access-control-allow-origin"]).toBe("https://plumbox.plumtrips.com");
    expect(h["access-control-allow-credentials"]).toBe("true");
  });
});
