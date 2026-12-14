// apps/backend/src/component/flight/utilsFlight.ts

import zlib from "zlib";
import readline from "readline";
import {bontonAuthenticate } from "../service+lib/bonton.auth.js";
import { httpFlight, httpFlightStream } from "../service+lib/http.js";
import { assertSupplierWriteAllowed } from "./supplierWriteGuard.js";
import type {
  BontonSearchRequest,
  BontonSearchChunk,
  BontonSearchData,
  BontonNextRequest,
  BontonNextResponse,
  BontonFareRuleRequest,
  BontonFareRuleResponse,
  BontonFareQuoteRequest,
  BontonFareQuoteResponse,
  BontonSeatMapRequest,
  BontonSeatMapResponse,
  BontonMealBaggageRequest,
  BontonMealBaggageResponse,
  BontonBookRequest,
  BontonBookResponse,
  BontonRetrieveResponse,
  BontonAirportComboResponse,
  BontonCreateAmendmentRequest,
  BontonCreateAmendmentResponse,
  BontonAcceptAmendmentData,
  BontonAcceptAmendmentResponse,
  BontonCancelAmendmentRequest,
  BontonCancelAmendmentData,
  BontonCancelAmendmentResponse,
  BontonWalletBalanceData,
  BontonWalletBalanceResponse,
} from "./flightComponent.js";

export const upper = (s: string) => String(s || "").trim().toUpperCase();

export async function rawWalletBalance(): Promise<BontonWalletBalanceData> {
  const { data } = await httpFlight.get<BontonWalletBalanceResponse>(
    "/flightapi/wallet/balance",
    { headers: { Accept: "application/json" } },
  );

  if (!data.success) {
    throw new Error(data.message || "Failed to fetch Bonton wallet balance");
  }

  if (!data.data || !Number.isFinite(Number(data.data.balance))) {
    throw new Error("Bonton wallet balance response is invalid");
  }

  return {
    ...data.data,
    balance: Number(data.data.balance),
  };
}

export async function rawSearch(params: BontonSearchRequest): Promise<{
  merged: BontonSearchData | null;
  chunks: BontonSearchChunk[];
}> {
  const response = await httpFlightStream("/flightapi/search", params);

  const gunzip = zlib.createGunzip();
  (response.data as NodeJS.ReadableStream).pipe(gunzip);

  const rl = readline.createInterface({ input: gunzip, crlfDelay: Infinity });

  const chunks: BontonSearchChunk[] = [];
  let merged: BontonSearchData | null = null;

  for await (const rawLine of rl) {
    const line = rawLine.trim();

    if (!line || line === "null") continue;

    let parsed: any;
    try {
      parsed = JSON.parse(line);
    } catch (e) {
      console.warn("[rawSearch] Ignoring malformed Bonton response chunk");
      continue;
    }

    if (parsed?.type === "error") {
      throw new Error(parsed.message || "Bonton search stream error");
    }

    const chunk = parsed as BontonSearchChunk & Record<string, any>;
    if (chunk?.success === false) {
      throw new Error(chunk.message || "Bonton search returned an error");
    }

    chunks.push(chunk);

    const chunkData: BontonSearchData | null =
      (chunk as any)?.data ??
      (Array.isArray((chunk as any)?.flt) ? (chunk as any) : null);

    if (chunkData) {
      if (!merged) {
        merged = { ...chunkData, flt: [...(chunkData.flt || [])] };
      } else {
        merged.flt.push(...(chunkData.flt || []));
        merged.cnt = chunkData.cnt ?? merged.cnt;
        merged.onwcnt = chunkData.onwcnt ?? merged.onwcnt;
        merged.retcnt = chunkData.retcnt ?? merged.retcnt;
        merged.iscmp = chunkData.iscmp;
        merged.sId = chunkData.sId ?? merged.sId;
        merged.stid = chunkData.stid ?? merged.stid;
        merged.fltdata = chunkData.fltdata ?? merged.fltdata;
      }

      if (chunkData.iscmp) {
        break;
      }
    }
  }

  rl.close();

  return { merged, chunks };
}

export async function rawNext(params: BontonNextRequest): Promise<BontonNextResponse> {
  try {
    const { data } = await httpFlight.post<BontonNextResponse>("/flightapi/next", params, {
      headers: { "Content-Type": "application/json", Accept: "application/json" },
    });

    if ((data as any)?.success === false) {
      throw new Error((data as any).message || "Bonton /next failed");
    }

    return data;
  } catch (e: any) {
    if (e?.response) {
      console.error("[rawNext] Bonton request failed", {
        status: e.response.status,
        errorCode: e.response.data?.errorCode,
      });
    } else {
      console.error("[rawNext] Request failed with no response object:", e.message);
    }
    throw e;
  }
}

export async function rawFareRule(params: BontonFareRuleRequest): Promise<string> {
  const { data } = await httpFlight.post<BontonFareRuleResponse>("/flightapi/fare-rules", params, {
    headers: { "Content-Type": "application/json", Accept: "application/json" },
  });

  if (!data.success) {
    throw new Error(data.message || "FareRule failed");
  }

  return data.data;
}

export async function rawFareQuote(params: BontonFareQuoteRequest): Promise<BontonFareQuoteResponse["data"]> {
  try {
    const { data } = await httpFlight.post<BontonFareQuoteResponse>("/flightapi/fare-quote", params, {
      headers: { "Content-Type": "application/json", Accept: "application/json" },
    });

    if (!data.success) {
      const msg = data.message || "";
      console.warn("[rawFareQuote] Bonton reported failure (success:false):", msg);
      const isSession = /session|expired|trace|not\s*found|invalid/i.test(msg);
      const error = new Error(isSession ? "SESSION_EXPIRED" : msg || "FareQuote failed") as Error & {
        bontonErrorCode?: string;
      };
      error.bontonErrorCode = String(data.errorCode || "FARE_QUOTE_FAILED");
      throw error;
    }

    if (data.data?.err) {
      console.warn("[rawFareQuote] Bonton fare-quote data.err:", data.data.err);
      const error = new Error(data.data.err) as Error & { bontonErrorCode?: string };
      error.bontonErrorCode = String(data.errorCode || "FARE_QUOTE_FAILED");
      throw error;
    }

    return data.data;
  } catch (e: any) {
    if (e?.response) {
      console.error("[rawFareQuote] Bonton request failed", {
        status: e.response.status,
        errorCode: e.response.data?.errorCode,
        responseMessage: e.response.data?.message ?? e.response.data?.Message ?? e.response.data?.error,
        requestShape: {
          hasFlightId: !!params.id,
          hasSearchId: !!params.sId,
          hasOnwardTripId: !!params.owtId,
          hasReturnFlightId: !!params.rId,
          hasReturnTripId: !!params.rwtId,
          returnFlightIdEmpty: params.rId === "",
          returnTripIdEmpty: params.rwtId === "",
        },
      });
      const responseCode = e.response.data?.errorCode;
      if (responseCode && !e.bontonErrorCode) {
        e.bontonErrorCode = String(responseCode);
      }
    }
    throw e;
  }
}

export function isBontonSearchExpiredError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const failure = error as {
    bontonErrorCode?: unknown;
    response?: { data?: { errorCode?: unknown; message?: unknown; Message?: unknown } };
  };
  const errorCode = failure.bontonErrorCode ?? failure.response?.data?.errorCode;
  const message = failure.response?.data?.message ?? failure.response?.data?.Message;
  return String(errorCode || "") === "REQ002" || /please search again/i.test(String(message || ""));
}

export async function rawSeatMap(params: BontonSeatMapRequest): Promise<BontonSeatMapResponse["data"]> {
  const { data } = await httpFlight.post<BontonSeatMapResponse>("/flightapi/ssr-seat", params, {
    headers: { "Content-Type": "application/json", Accept: "application/json" },
  });

  if (!data.success) {
    throw new Error(data.message || "Seat map fetch failed");
  }

  return data.data;
}

export async function rawMealBaggage(params: BontonMealBaggageRequest): Promise<BontonMealBaggageResponse["data"]> {
  const { data } = await httpFlight.post<BontonMealBaggageResponse>("/flightapi/ssr-meal-baggage", params, {
    headers: { "Content-Type": "application/json", Accept: "application/json" },
  });

  if (!data.success) {
    throw new Error(data.message || "Meal/baggage fetch failed");
  }

  return data.data;
}

export async function rawBook(params: BontonBookRequest): Promise<BontonBookResponse["data"]> {
  assertSupplierWriteAllowed();
  try {
    const { data } = await httpFlight.post<BontonBookResponse>("/flightapi/book", params, {
      headers: { "Content-Type": "application/json", Accept: "application/json" },
    });

    if (!data.success) {
      console.warn("[rawBook] Bonton reported failure (success:false):", data.message);
      const error = new Error(data.message || "Book failed") as Error & { bontonErrorCode?: string };
      error.bontonErrorCode = String(data.errorCode || "BOOK_FAILED");
      throw error;
    }

    return data.data;
  } catch (e: any) {
    if (e?.response) {
      console.error("[rawBook] Bonton request failed", {
        status: e.response.status,
        errorCode: e.response.data?.errorCode,
      });
      const responseCode = e.response.data?.errorCode;
      if (responseCode && !e.bontonErrorCode) {
        e.bontonErrorCode = String(responseCode);
      }
    } else if (!e?.bontonErrorCode) {
      console.error("[rawBook] Request failed with no response object:", e.message);
    }
    throw e;
  }
}

export async function rawInitiateAmend(bookingCode: string): Promise<BontonRetrieveResponse["data"]> {
  const { data } = await httpFlight.get<BontonRetrieveResponse>(
    `/amendmentapi/amendment-initiate/${encodeURIComponent(bookingCode)}`,
    { headers: { Accept: "application/json" } },
  );

  if (!data.success) {
    throw new Error(data.message || "Amendment initiation failed");
  }

  return data.data;
}

export async function rawCreateAmendment(
  params: BontonCreateAmendmentRequest,
): Promise<BontonCreateAmendmentResponse["data"]> {
  assertSupplierWriteAllowed();
  try {
    const { data } = await httpFlight.post<BontonCreateAmendmentResponse>("/amendmentapi/amendment-raise", params, {
      headers: { "Content-Type": "application/json", Accept: "application/json" },
    });

    if (!data.success) {
      const error = new Error(data.message || "Amendment request failed") as Error & { bontonErrorCode?: string };
      error.bontonErrorCode = String(data.errorCode || "AMEND_FAILED");
      throw error;
    }

    return data.data;
  } catch (e: any) {
    if (e?.response) {
      console.error("[rawCreateAmendment] Bonton request failed", {
        status: e.response.status,
        errorCode: e.response.data?.errorCode,
      });
      const responseCode = e.response.data?.errorCode;
      if (responseCode && !e.bontonErrorCode) e.bontonErrorCode = String(responseCode);
    } else if (!e?.bontonErrorCode) {
      console.error("[rawCreateAmendment] Request failed with no response object:", e.message);
    }
    throw e;
  }
}



export async function rawRetrieve(bookingCode: string): Promise<BontonRetrieveResponse["data"]> {
  const { data } = await httpFlight.get<BontonRetrieveResponse>(
    `/flightapi/retrieve/${encodeURIComponent(bookingCode)}`,
    { headers: { Accept: "application/json" } },
  );

  if (!data.success) {
    throw new Error(data.message || "Retrieve failed");
  }

  return data.data;
}

export async function rawRetrieveAmend(referenceCode: string): Promise<BontonRetrieveResponse["data"]> {
  const { data } = await httpFlight.get<BontonRetrieveResponse>(
    `/amendmentapi/amendment-retrieval/${encodeURIComponent(referenceCode)}`,
    { headers: { Accept: "application/json" } },
  );

  if (!data.success) {
    throw new Error(data.message || "Retrieve failed");
  }

  return data.data;
}

function attachBontonError(tag: string, e: any) {
  if (e?.response) {
    console.error(`[${tag}] Bonton request failed`, {
      status: e.response.status,
      errorCode: e.response.data?.errorCode,
    });
    const responseCode = e.response.data?.errorCode;
    if (responseCode && !e.bontonErrorCode) e.bontonErrorCode = String(responseCode);
  } else if (!e?.bontonErrorCode) {
    console.error(`[${tag}] Request failed with no response object:`, e.message);
  }
  return e;
}

export async function rawAcceptAmendment(referenceCode: string): Promise<BontonAcceptAmendmentData> {
  assertSupplierWriteAllowed();
  const url = `/amendmentapi/accept/${encodeURIComponent(referenceCode)}`;

  try {
    const { data } = await httpFlight.post<BontonAcceptAmendmentResponse>(url, {}, {
      headers: { "Content-Type": "application/json", Accept: "application/json" },
    });

    if (!data.success) {
      const error = new Error(data.message || "Accept amendment failed") as Error & { bontonErrorCode?: string };
      error.bontonErrorCode = String(data.errorCode || "AMEND_ACCEPT_FAILED");
      throw error;
    }

    return data.data;
  } catch (e: any) {
    throw attachBontonError("rawAcceptAmendment", e);
  }
}

export async function rawCancelAmendment(
  params: BontonCancelAmendmentRequest,
): Promise<BontonCancelAmendmentData> {
  assertSupplierWriteAllowed();
  try {
    const { data } = await httpFlight.post<BontonCancelAmendmentResponse>("/amendmentapi/cancel", params, {
      headers: { "Content-Type": "application/json", Accept: "application/json" },
    });

    if (!data.success) {
      const error = new Error(data.message || "Cancel amendment failed") as Error & { bontonErrorCode?: string };
      error.bontonErrorCode = String(data.errorCode || "AMEND_CANCEL_FAILED");
      throw error;
    }

    return data.data;
  } catch (e: any) {
    throw attachBontonError("rawCancelAmendment", e);
  }
}

export async function rawAirportCombo(searchFor: string): Promise<BontonAirportComboResponse> {
  const bontonToken = await bontonAuthenticate();

  const { data } = await httpFlight.get<BontonAirportComboResponse>(
    "/flightapi/getAirportMstCombo",
    {
      params: { SearchFor: searchFor },
      headers: { Accept: "application/json", Authorization: `Bearer ${bontonToken}` },
    },
  );

  return data;
}