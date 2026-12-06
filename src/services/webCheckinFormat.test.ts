import { describe, it, expect } from "vitest";
import { boardingPassFilename, flightLabel, BOARDING_PASS_NAME_MAX } from "./webCheckinFormat.js";

const leg = { airline: "EK", flightNo: "EK 511", origin: "DEL", destination: "DXB" };

describe("flightLabel", () => {
  it("doesn't double the airline code", () => {
    expect(flightLabel("6E", "6E 6022")).toBe("6E 6022");
    expect(flightLabel("6E", "6E6022")).toBe("6E6022");
    expect(flightLabel("6E", "6022")).toBe("6E 6022");
    expect(flightLabel("", "AI 101")).toBe("AI 101");
    expect(flightLabel("AI", "")).toBe("AI");
  });
});

describe("boardingPassFilename", () => {
  it("normal case: <flightNo>-<Passenger-Name>-<ORIGIN>-<DEST>.pdf", () => {
    expect(boardingPassFilename(leg, "Aarav Mehta", "application/pdf")).toBe("EK511-Aarav-Mehta-DEL-DXB.pdf");
  });

  it("no duplicated airline code, whether or not the flight number carries it", () => {
    expect(boardingPassFilename({ ...leg, airline: "6E", flightNo: "6E 6022" }, "Aarav Mehta", "application/pdf")).toBe("6E6022-Aarav-Mehta-DEL-DXB.pdf");
    expect(boardingPassFilename({ ...leg, airline: "6E", flightNo: "6022" }, "Aarav Mehta", "application/pdf")).toBe("6E6022-Aarav-Mehta-DEL-DXB.pdf");
  });

  it("PNG vs PDF vs JPEG: extension from the stored mimeType, not the uploaded name", () => {
    expect(boardingPassFilename(leg, "Aarav Mehta", "image/png")).toBe("EK511-Aarav-Mehta-DEL-DXB.png");
    expect(boardingPassFilename(leg, "Aarav Mehta", "IMAGE/JPEG")).toBe("EK511-Aarav-Mehta-DEL-DXB.jpg");
    expect(boardingPassFilename(leg, "Aarav Mehta", "")).toBe("EK511-Aarav-Mehta-DEL-DXB.pdf");
  });

  it("spaces, dots, apostrophes and repeats collapse to single hyphens", () => {
    expect(boardingPassFilename(leg, "  Dr.  A.   K.  D'Souza ", "application/pdf")).toBe("EK511-Dr-A-K-DSouza-DEL-DXB.pdf");
    expect(boardingPassFilename(leg, "Mary-Jane -- O’Neil", "application/pdf")).toBe("EK511-Mary-Jane-ONeil-DEL-DXB.pdf");
  });

  it("non-ASCII: accents folded, other scripts dropped; only letters, digits, hyphens", () => {
    expect(boardingPassFilename(leg, "José Müller-Ångström", "application/pdf")).toBe("EK511-Jose-Muller-Angstrom-DEL-DXB.pdf");
    expect(boardingPassFilename(leg, "आरव Mehta", "application/pdf")).toBe("EK511-Mehta-DEL-DXB.pdf");
    expect(boardingPassFilename(leg, "आरव", "application/pdf")).toBe("EK511-DEL-DXB.pdf");
    for (const n of ["José Müller", "a/b\c:d*e?f\"g<h>i|j", "Ünïcödé 😀 name"]) {
      expect(boardingPassFilename(leg, n, "image/png")).toMatch(/^[A-Za-z0-9]+(-[A-Za-z0-9]+)*\.png$/);
    }
  });

  it("missing flight number: that part is left out", () => {
    expect(boardingPassFilename({ ...leg, flightNo: "" }, "Aarav Mehta", "application/pdf")).toBe("Aarav-Mehta-DEL-DXB.pdf");
    expect(boardingPassFilename({ origin: "del", destination: "dxb" }, "Aarav Mehta", "application/pdf")).toBe("Aarav-Mehta-DEL-DXB.pdf");
  });

  it("nothing usable → boarding-pass.<ext>", () => {
    expect(boardingPassFilename(null, "", "image/png")).toBe("boarding-pass.png");
  });

  it("capped at 80 characters including the extension, never ending in a hyphen", () => {
    const name = boardingPassFilename(leg, "Venkata Narasimha Raju Vari Lakshmi Prasanna Kumari Sri Sai Ramalingeswara Rao", "application/pdf");
    expect(name.length).toBeLessThanOrEqual(BOARDING_PASS_NAME_MAX);
    expect(name).toMatch(/^EK511-Venkata-[A-Za-z0-9-]*[A-Za-z0-9]\.pdf$/);
  });
});
