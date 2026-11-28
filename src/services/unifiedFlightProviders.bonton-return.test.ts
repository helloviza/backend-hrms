import { describe, expect, it, vi, beforeEach } from "vitest";

const fareQuoteCalls: any[] = [];

vi.mock("../bonton/component/flightService.js", () => ({
  getFareQuote: vi.fn(async (request: any) => {
    fareQuoteCalls.push(request);
    return {
      dId: `detail-${request.id}`,
      slpr: request.rId ? 12650 : 8500,
      cur: "inr",
      far: [],
      ow: { org: "DEL", dst: "BOM", sttm: "2026-12-01T10:00:00", entm: "2026-12-01T12:00:00", ttldur: 120, stp: 0 },
      seg: [{
        orgapc: "DEL",
        desapc: "BOM",
        deptm: "2026-12-01T10:00:00",
        arrtm: "2026-12-01T12:00:00",
        airco: "6E",
        airnm: "IndiGo",
        fltno: "501",
        ttldurtj: 120,
        adtbag: "15 KG",
      }],
    };
  }),
  buildBontonFareQuoteRequest: vi.fn((flight: any, sId: string, options: any) => ({
    id: flight.id,
    owtId: flight.tId,
    ...(options.returnFlight ? { rId: options.returnFlight.id, rwtId: options.returnFlight.tId } : {}),
    sId,
  })),
}));

import {
  getUnifiedFlightProviderAdapter,
} from "./unifiedFlightProviders.js";
import { buildBontonFareQuoteRequest } from "../bonton/component/flightService.js";

const session = {
  providerContexts: [
    {
      resultId: "onward-1",
      provider: "BONTON",
      context: {
        flight: {
          id: "onward-id",
          tId: "onward-trip",
          isret: false,
          isdomret: true,
          salpr: 8500,
        },
        sId: "search-1",
        tripType: "RETURN",
      },
    },
    {
      resultId: "return-1",
      provider: "BONTON",
      context: {
        flight: {
          id: "return-id",
          tId: "return-trip",
          isret: true,
          isdomret: true,
          salpr: 4150,
        },
        sId: "search-1",
        tripType: "RETURN",
      },
    },
  ],
};

const baseInput = {
  resultId: "onward-1",
  providerContext: session.providerContexts[0],
  session,
  workspaceId: "ws-1",
};

describe("Bonton return trip fare quote auto-pairing", () => {
  beforeEach(() => {
    fareQuoteCalls.length = 0;
  });

  it("pairs an onward selection with the return leg from session contexts", async () => {
    const adapter = getUnifiedFlightProviderAdapter("BONTON");
    const result = await adapter.quote({ ...baseInput });

    expect(result.flight.id).toBe("onward-1");
    expect(result.resultIndexes[0]).toBe("detail-onward-id");
    expect(fareQuoteCalls).toHaveLength(1);
    const [request] = fareQuoteCalls;
    expect(request.id).toBe("onward-id");
    expect(request.owtId).toBe("onward-trip");
    expect(request.rId).toBe("return-id");
    expect(request.rwtId).toBe("return-trip");
  });

  it("pairs a return selection with the onward leg and swaps roles", async () => {
    const adapter = getUnifiedFlightProviderAdapter("BONTON");
    const input = {
      ...baseInput,
      resultId: "return-1",
      providerContext: session.providerContexts[1],
    };
    const result = await adapter.quote(input);

    expect(result.flight.id).toBe("return-1");
    expect(result.resultIndexes[0]).toBe("detail-onward-id");
    expect(fareQuoteCalls).toHaveLength(1);
    const [request] = fareQuoteCalls;
    expect(request.id).toBe("onward-id");
    expect(request.owtId).toBe("onward-trip");
    expect(request.rId).toBe("return-id");
    expect(request.rwtId).toBe("return-trip");
  });

  it("does not auto-pair when tripType is not RETURN", async () => {
    const adapter = getUnifiedFlightProviderAdapter("BONTON");
    const input = {
      ...baseInput,
      providerContext: {
        ...session.providerContexts[0],
        context: { ...session.providerContexts[0].context, tripType: "ONEWAY" },
      },
    };
    await adapter.quote(input);

    expect(fareQuoteCalls).toHaveLength(1);
    const [request] = fareQuoteCalls;
    expect(request.rId).toBeUndefined();
    expect(request.rwtId).toBeUndefined();
  });

  it("does not auto-pair when no opposite leg exists in session contexts", async () => {
    const adapter = getUnifiedFlightProviderAdapter("BONTON");
    const input = {
      ...baseInput,
      session: { providerContexts: [session.providerContexts[0]] },
    };
    await adapter.quote(input);

    expect(fareQuoteCalls).toHaveLength(1);
    const [request] = fareQuoteCalls;
    expect(request.id).toBe("onward-id");
    expect(request.rId).toBeUndefined();
    expect(request.rwtId).toBeUndefined();
  });

  it("pairs via direction fallback when isret flags match on both legs", async () => {
    const adapter = getUnifiedFlightProviderAdapter("BONTON");
    const sameIsretSession = {
      providerContexts: [
        {
          resultId: "onward-1",
          provider: "BONTON",
          context: {
            flight: {
              id: "onward-id",
              tId: "onward-trip",
              isret: true,
              isdomret: true,
              salpr: 8500,
              fltseg: [{ orgapco: "DEL", desapco: "BOM", deptm: "2026-12-01T10:00:00", arrtm: "2026-12-01T12:00:00", airco: "6E", fltno: "501" }],
            },
            sId: "search-1",
            tripType: "RETURN",
            isReturn: true,
          },
        },
        {
          resultId: "return-1",
          provider: "BONTON",
          context: {
            flight: {
              id: "return-id",
              tId: "return-trip",
              isret: true,
              isdomret: true,
              salpr: 4150,
              fltseg: [{ orgapco: "BOM", desapco: "DEL", deptm: "2026-12-05T10:00:00", arrtm: "2026-12-05T12:00:00", airco: "6E", fltno: "502" }],
            },
            sId: "search-1",
            tripType: "RETURN",
            isReturn: true,
          },
        },
      ],
    };
    const input = {
      resultId: "return-1",
      providerContext: sameIsretSession.providerContexts[1],
      session: sameIsretSession,
      workspaceId: "ws-1",
    };
    const result = await adapter.quote(input);

    expect(result.flight.id).toBe("return-1");
    expect(result.resultIndexes[0]).toBe("detail-onward-id");
    expect(fareQuoteCalls).toHaveLength(1);
    const [request] = fareQuoteCalls;
    expect(request.id).toBe("onward-id");
    expect(request.owtId).toBe("onward-trip");
    expect(request.rId).toBe("return-id");
    expect(request.rwtId).toBe("return-trip");
  });

  it("auto-pairs when tripType is not RETURN but isReturn is true", async () => {
    const adapter = getUnifiedFlightProviderAdapter("BONTON");
    const isReturnSession = {
      providerContexts: [
        {
          resultId: "onward-1",
          provider: "BONTON",
          context: {
            flight: {
              id: "onward-id",
              tId: "onward-trip",
              isret: false,
              isdomret: true,
              salpr: 8500,
            },
            sId: "search-1",
            tripType: "ONEWAY",
            isReturn: true,
          },
        },
        {
          resultId: "return-1",
          provider: "BONTON",
          context: {
            flight: {
              id: "return-id",
              tId: "return-trip",
              isret: true,
              isdomret: true,
              salpr: 4150,
            },
            sId: "search-1",
            tripType: "ONEWAY",
            isReturn: true,
          },
        },
      ],
    };
    const input = {
      resultId: "return-1",
      providerContext: isReturnSession.providerContexts[1],
      session: isReturnSession,
      workspaceId: "ws-1",
    };
    const result = await adapter.quote(input);

    expect(result.flight.id).toBe("return-1");
    expect(result.resultIndexes[0]).toBe("detail-onward-id");
    expect(fareQuoteCalls).toHaveLength(1);
    const [request] = fareQuoteCalls;
    expect(request.id).toBe("onward-id");
    expect(request.owtId).toBe("onward-trip");
    expect(request.rId).toBe("return-id");
    expect(request.rwtId).toBe("return-trip");
  });
});
