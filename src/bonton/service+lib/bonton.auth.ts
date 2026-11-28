import { bontonhttpShared } from "./http.js";

interface BontonAuthResponse {
  status: boolean;
  token?: string;
  expiresAt?: string;
  success?: string | boolean;
  message?: string;
  errorCode?: string;
}

interface BontonTokenCache {
  bontonToken: string | null;
  expiresAt: number;
}

let bontonCache: BontonTokenCache = {
  bontonToken: null,
  expiresAt: 0,
};

function getKeys() {
  return {
    apiKey: process.env.BONTON_API_KEY?.trim(),
    secretKey: process.env.BONTON_SECRET_KEY?.trim(),
  };
}

function isFresh(): boolean {
  return (
    !!bontonCache.bontonToken &&
    Date.now() < bontonCache.expiresAt
  );
}

export async function bontonAuthenticate(): Promise<string> {
  // Reuse existing token if it hasn't expired
  if (isFresh()) {
    return bontonCache.bontonToken!;
  }

  if (!process.env.BONTON_AUTH_BASE_URL?.trim()) {
    throw new Error("BONTON_AUTH_BASE_URL is not configured");
  }

  const { apiKey, secretKey } = getKeys();

  if (!apiKey) {
    throw new Error("BONTON_API_KEY is not configured");
  }

  if (!secretKey) {
    throw new Error("BONTON_SECRET_KEY is not configured");
  }

  console.log("[Bonton Auth] Generating new JWT token...");

  try {
    const { data } =
      await bontonhttpShared.post<BontonAuthResponse>(
        "/auth/v2/auth",
        {
          apiKey,
          secretKey,
        },
        {
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
          },
        }
      );

    if (!data?.status) {
      throw new Error(
        data?.message ||
        `Bonton authentication failed${
          data?.errorCode
            ? ` (${data.errorCode})`
            : ""
        }`
      );
    }

    if (!data.token) {
      throw new Error(
        "Bonton authentication succeeded but no token was returned"
      );
    }

    if (!data.expiresAt) {
      throw new Error(
        "Bonton authentication succeeded but no expiresAt was returned"
      );
    }

    const expiresAt = Date.parse(data.expiresAt);

    if (Number.isNaN(expiresAt)) {
      throw new Error(
        `Invalid Bonton expiresAt value: ${data.expiresAt}`
      );
    }

    bontonCache = {
      bontonToken: data.token,
      expiresAt,
    };

    console.log(
      `[Bonton Auth] Token acquired. Expires at ${data.expiresAt}`
    );

    return data.token;
  } catch (err: any) {
    bontonCache = {
      bontonToken: null,
      expiresAt: 0,
    };

    const status = err?.response?.status;

    const message =
      err?.response?.data?.message ||
      err?.response?.data?.errorCode ||
      err?.message ||
      "Bonton authentication request failed";

    throw new Error(
      status
        ? `Bonton authentication failed: HTTP ${status}: ${message}`
        : message
    );
  }
}