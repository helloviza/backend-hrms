import { describe, expect, it } from "vitest";
import { buildBontonRequest } from "./flightSearch.js";

describe("buildBontonRequest", () => {
  it("maps a return search to Bonton's request fields and cabin names", () => {
    expect(buildBontonRequest({
      origin: "del",
      destination: "bom",
      departDate: "2026-12-01",
      returnDate: "2026-12-10",
      cabinClass: "Premium Economy",
      adults: 2,
      children: 1,
      infants: 1,
    })).toEqual({
      org: "DEL",
      dst: "BOM",
      ddt: "2026-12-01",
      rdt: "2026-12-10",
      cbcls: "Premium Economy",
      fartyp: "Regular",
      adt: 2,
      chd: 1,
      inf: 1,
      mcty: [],
      tid: "",
    });
  });

  it("preserves native Bonton search references", () => {
    expect(buildBontonRequest({
      org: "del",
      dst: "bom",
      ddt: "2026-12-01",
      cbcls: "First",
      fartyp: "Student",
      adt: 1,
      chd: 0,
      inf: 0,
      mcty: [],
      tid: "tenant-1",
      stid: "provider-search-1",
    })).toMatchObject({
      org: "DEL",
      dst: "BOM",
      cbcls: "First",
      fartyp: "Student",
      tid: "tenant-1",
    });
  });
});
