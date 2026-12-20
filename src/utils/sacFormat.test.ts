// HSN/SAC column cell (invoice + credit-note PDFs): the stored code, or "—".
// Test codes are arbitrary digits, not real SAC values.
import { describe, it, expect } from "vitest";
import { sacCell, cleanSac, SAC_RE } from "./sacFormat.js";
import * as sacCodes from "./sacCodes.js";

describe("sacCell", () => {
  it("shows a stored 6- or 8-digit code (trimmed)", () => {
    expect(sacCell("111111")).toBe("111111");
    expect(sacCell(" 22222222 ")).toBe("22222222");
  });
  it('shows "—" for empty, missing, or not-a-code values (no backfill)', () => {
    for (const v of ["", undefined, null, "12ab", "12345", "1234567", 111111, {}]) expect(sacCell(v)).toBe("—");
  });
  it("sacCodes.ts still exports the same SAC_RE / cleanSac", () => {
    expect(sacCodes.SAC_RE).toBe(SAC_RE);
    expect(sacCodes.cleanSac).toBe(cleanSac);
  });
});
