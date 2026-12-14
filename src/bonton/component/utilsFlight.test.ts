import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../service+lib/http.js", () => ({
  httpFlight: { get: vi.fn(), post: vi.fn() },
  httpFlightStream: vi.fn(),
}));

import { httpFlight } from "../service+lib/http.js";
import {
  isBontonSearchExpiredError,
  rawAcceptAmendment,
  rawBook,
  rawCancelAmendment,
  rawCreateAmendment,
} from "./utilsFlight.js";

const originalNodeEnv = process.env.NODE_ENV;

beforeEach(() => {
  process.env.NODE_ENV = "test";
  vi.clearAllMocks();
});

afterAll(() => {
  if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = originalNodeEnv;
});

describe("Bonton supplier writes in test mode", () => {
  it.each([
    ["book", () => rawBook({} as Parameters<typeof rawBook>[0])],
    ["create amendment", () => rawCreateAmendment({} as Parameters<typeof rawCreateAmendment>[0])],
    ["accept amendment", () => rawAcceptAmendment("reference")],
    ["cancel amendment", () => rawCancelAmendment({} as Parameters<typeof rawCancelAmendment>[0])],
  ])("%s is blocked before making an HTTP request", async (_name, write) => {
    await expect(write()).rejects.toMatchObject({ code: "SUPPLIER_WRITE_DISABLED" });
    expect(httpFlight.get).not.toHaveBeenCalled();
    expect(httpFlight.post).not.toHaveBeenCalled();
  });
});

describe("Bonton stale-search errors", () => {
  it("recognizes the provider's REQ002 response without exposing it to customers", () => {
    expect(isBontonSearchExpiredError({
      response: { data: { errorCode: "REQ002", message: "Please search again!!" } },
    })).toBe(true);
    expect(isBontonSearchExpiredError(new Error("network error"))).toBe(false);
  });
});
