import { describe, it, expect } from "vitest";
import { getSacForLine, validateSacCodes, sacCodesSetEntries } from "./sacCodes.js";
import { MANUAL_BOOKING_TYPES } from "../models/ManualBooking.js";

// Test codes are arbitrary 6/8-digit strings, not real SAC values.
const settings = {
  sacCodes: { byServiceType: { FLIGHT: "111111", HOTEL: "222222" }, serviceFeeSac: "333333" },
};

describe("getSacForLine", () => {
  it("COST row → the service type's code", () => {
    expect(getSacForLine("FLIGHT", "COST", settings)).toBe("111111");
    expect(getSacForLine("HOTEL", "COST", settings)).toBe("222222");
  });

  it("SERVICE_FEE row → the agent-fee code, whatever the service type", () => {
    expect(getSacForLine("FLIGHT", "SERVICE_FEE", settings)).toBe("333333");
    expect(getSacForLine("VISA", "SERVICE_FEE", settings)).toBe("333333");
  });

  it("a row with no rowType is treated as a cost / single taxed line", () => {
    expect(getSacForLine("HOTEL", undefined, settings)).toBe("222222");
  });

  it("unset → empty string", () => {
    expect(getSacForLine("VISA", "COST", settings)).toBe("");
    expect(getSacForLine("FLIGHT", "SERVICE_FEE", { sacCodes: { byServiceType: {}, serviceFeeSac: "" } })).toBe("");
    expect(getSacForLine("FLIGHT", "COST", { sacCodes: undefined })).toBe("");
    expect(getSacForLine("FLIGHT", "COST", {} as any)).toBe("");
    expect(getSacForLine("FLIGHT", "COST", null)).toBe("");
    expect(getSacForLine(undefined, "COST", settings)).toBe("");
  });
});

describe("validateSacCodes", () => {
  it("accepts empty, partial and full maps", () => {
    expect(validateSacCodes(undefined)).toBeNull();
    expect(validateSacCodes({})).toBeNull();
    expect(validateSacCodes({ byServiceType: {}, serviceFeeSac: "" })).toBeNull();
    expect(validateSacCodes({ byServiceType: { FLIGHT: "123456", HOTEL: "" } })).toBeNull();
    expect(validateSacCodes({ serviceFeeSac: " 654321 " })).toBeNull();
    expect(validateSacCodes({ byServiceType: { HOTEL: "12345678" }, serviceFeeSac: "87654321" })).toBeNull();
    const full = Object.fromEntries(MANUAL_BOOKING_TYPES.map((t) => [t, "123456"]));
    expect(validateSacCodes({ byServiceType: full, serviceFeeSac: "123456" })).toBeNull();
  });

  it("covers exactly the 20 service types", () => {
    expect(MANUAL_BOOKING_TYPES).toHaveLength(20);
  });

  it("rejects an unknown service-type key", () => {
    expect(validateSacCodes({ byServiceType: { SPACESHIP: "123456" } })).toMatch(/unknown service type "SPACESHIP"/);
    expect(validateSacCodes({ byServiceType: { flight: "123456" } })).toMatch(/unknown service type/);
  });

  it("rejects malformed codes", () => {
    for (const bad of ["12345", "1234567", "123456789", "99855A", "998 55", "-12345"]) {
      expect(validateSacCodes({ byServiceType: { FLIGHT: bad } })).toMatch(/6 or 8 digits/);
      expect(validateSacCodes({ serviceFeeSac: bad })).toMatch(/6 or 8 digits/);
    }
    expect(validateSacCodes({ byServiceType: { FLIGHT: 123456 } })).toMatch(/must be a string/);
  });

  it("rejects wrong shapes and unknown fields", () => {
    expect(validateSacCodes("123456")).toMatch(/must be an object/);
    expect(validateSacCodes({ byServiceType: ["123456"] })).toMatch(/must be an object/);
    expect(validateSacCodes({ hsn: {} })).toMatch(/unknown field "hsn"/);
  });
});

describe("sacCodesSetEntries", () => {
  it("writes dotted keys, keeps only filled codes, trims", () => {
    expect(sacCodesSetEntries({ byServiceType: { FLIGHT: " 123456 ", HOTEL: "" }, serviceFeeSac: " 654321" })).toEqual({
      "sacCodes.byServiceType": { FLIGHT: "123456" },
      "sacCodes.serviceFeeSac": "654321",
    });
  });

  it("leaves the half that was not sent alone", () => {
    expect(sacCodesSetEntries({ serviceFeeSac: "654321" })).toEqual({ "sacCodes.serviceFeeSac": "654321" });
    expect(sacCodesSetEntries({ byServiceType: {} })).toEqual({ "sacCodes.byServiceType": {} });
  });
});
