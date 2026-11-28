import { describe, expect, it } from "vitest";
import { buildBontonFareQuoteRequest } from "./flightService.js";

describe("buildBontonFareQuoteRequest", () => {
  it("uses the selected Bonton flight id, search id, and outbound tId", () => {
    expect(buildBontonFareQuoteRequest({ id: "flight-1", tId: "trip-1" }, "search-1")).toEqual({
      id: "flight-1",
      rId: "",
      sId: "search-1",
      owtId: "trip-1",
      rwtId: "",
    });
  });

  it("rejects incomplete provider context", () => {
    expect(() => buildBontonFareQuoteRequest({ id: "flight-1", tId: "" }, "search-1")).toThrow(
      "Bonton fare quote requires the selected flight id, tId and search sId",
    );
  });

  it("includes the selected return flight identifiers in a round-trip quote", () => {
    expect(buildBontonFareQuoteRequest({
      id: "outbound-1",
      tId: "outbound-trip",
      rId: "return-1",
      rwtId: "return-trip",
      isret: true,
    }, "search-1")).toEqual({
      id: "outbound-1",
      rId: "return-1",
      sId: "search-1",
      owtId: "outbound-trip",
      rwtId: "return-trip",
    });
  });

  it("rejects a return quote when Bonton has not supplied its return identifiers", () => {
    expect(() => buildBontonFareQuoteRequest({
      id: "outbound-1",
      tId: "outbound-trip",
      isret: true,
    }, "search-1")).toThrow("Bonton return fare quote requires the selected onward flight as well as the return leg");
  });

  it("quotes an independently returned Bonton inbound result as its own leg", () => {
    expect(buildBontonFareQuoteRequest({
      id: "inbound-1",
      tId: "inbound-trip",
      isret: true,
      fltseg: [{ orgapco: "BOM", desapco: "DEL" }],
      disseg: [{ orgapco: "BOM", desapco: "DEL" }],
    } as any, "search-1")).toEqual({
      id: "inbound-1",
      rId: "",
      sId: "search-1",
      owtId: "inbound-trip",
      rwtId: "",
    });
  });

  it("reads return identifiers from a string-encoded inbound segment list", () => {
    expect(buildBontonFareQuoteRequest({
      id: "outbound-1",
      tId: "outbound-trip",
      isret: true,
      diseg: JSON.stringify([{ id: "return-1", tId: "return-trip" }]),
    } as any, "search-1")).toMatchObject({
      id: "outbound-1",
      rId: "return-1",
      owtId: "outbound-trip",
      rwtId: "return-trip",
    });
  });
});
