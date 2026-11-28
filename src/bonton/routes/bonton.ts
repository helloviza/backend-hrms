// apps/backend/src/routes/flights/index.ts

import { Router } from "express";


import {
  handleSearchController,
  getNextPage,
  getFareRule,
  getFareQuote,
  getSeatMap,
  getMealBaggage,
  bookFlight,
  getBookingDetails,
  getAirportCombo,
  getInitiateAmendment,
  createAmendment,
  getAmendmentDetails,
  acceptAmendment,
  cancelAmendment,
  getWalletBalance,
} from "../component/flightService.js";
import { normalizeBontonSsr } from "../../services/unifiedFlightProviders.js";



import { axiosMessage, FLIGHT_BASE, httpFlight } from "../service+lib/http.js";
import { bontonAuthenticate } from "../service+lib/bonton.auth.js";
import { requirePlatformAdmin } from "../../middleware/requirePlatformAdmin.js";

//import { getAirports, getAirlines } from "../../services/tbo/flight.service.js";


const r = Router();

const ok   = (data: any)                        => ({ ok: true, data });
const fail = (message: string, extra: any = {}) => ({ ok: false, message, ...extra });

r.get("/bonton/_auth-debug", async (_req, res) => {
  try {
    const token = await bontonAuthenticate();
    res.json(ok({ tokenPreview: token ? `${token.slice(0, 8)}…` : "(no token)", flightBase: FLIGHT_BASE }));
  } catch (e: any) {
    res.status(400).json(fail(axiosMessage(e), { flightBase: FLIGHT_BASE }));
  }
});

r.get("/bonton/health", async (_req, res) => {
  let tokenOk = false;
  try {
    const token = await bontonAuthenticate();
    tokenOk = typeof token === "string" && token.length > 0;
  } catch {
    tokenOk = false;
  }
  res.json(ok({ tokenOk, flightBase: FLIGHT_BASE }));
});

r.get("/bonton/wallet/balance", requirePlatformAdmin, async (_req, res) => {
  try {
    const data = await getWalletBalance();
    res.json(ok(data));
  } catch (e: any) {
    res.status(502).json(fail(axiosMessage(e), { errorCode: "BONTON_WALLET_BALANCE_FAILED" }));
  }
});

r.post("/bonton/search", async (req, res) => {
  console.log("[bonton/search] incoming body:", JSON.stringify(req.body, null, 2));
  const result = await handleSearchController(req.body);
  res.status(result.ok ? 200 : 400).json(result);
});

r.post("/bonton/next", async (req, res) => {
  try {
    const data = await getNextPage(req.body);
    res.json(ok(data));
  } catch (e: any) {
    res.status(400).json(fail(axiosMessage(e)));
  }
});

r.post("/bonton/fare-rule", async (req, res) => {
  try {
    const data = await getFareRule(req.body);
    res.json(ok(data));
  } catch (e: any) {
    res.status(400).json(fail(axiosMessage(e)));
  }
});

r.post("/bonton/fare-quote", async (req, res) => {
  try {
    const data = await getFareQuote(req.body);
    res.json(ok(data));
  } catch (e: any) {
    const msg = axiosMessage(e);
    if (msg === "SESSION_EXPIRED") {
      return res.status(410).json(fail("Your search has expired. Please search again for updated fares.", {
        errorCode: e?.bontonErrorCode ?? "SESSION_EXPIRED",
      }));
    }
    res.status(400).json(fail(msg, {
      errorCode: e?.bontonErrorCode ?? "FARE_QUOTE_FAILED",
    }));
  }
});

r.post("/bonton/seat-map", async (req, res) => {
  try {
    const data = await getSeatMap(req.body);
    res.json(ok(normalizeBontonSsr(data, null)));
  } catch (e: any) {
    res.status(502).json(fail(axiosMessage(e)));
  }
});

r.post("/bonton/meal-baggage", async (req, res) => {
  try {
    const data = await getMealBaggage(req.body);
    res.json(ok(normalizeBontonSsr(null, data)));
  } catch (e: any) {
    res.status(502).json(fail(axiosMessage(e)));
  }
});

// FIX: now surfaces e.bontonErrorCode (set by rawBook() on failure) to
// the frontend as `errorCode`, matching how /bonton/fare-quote already
// does it — and logs it server-side alongside the message.
r.post("/bonton/book", async (req, res) => {
  try {
    const data = await bookFlight(req.body);

    if (!data.status) {
      return res.status(400).json(fail(data.reason || "Booking failed", { bookingCode: data.code, ispf: data.ispf }));
    }

    res.json(ok(data));
  } catch (e: any) {
    const errMsg = axiosMessage(e);
    console.error("[/bonton/book] ❌ Error:", errMsg, "| errorCode:", e?.bontonErrorCode);
    res.status(400).json(fail(errMsg, { errorCode: e?.bontonErrorCode ?? "BOOK_FAILED" }));
  }
});

r.get("/bonton/retrieve/:bookingCode", async (req, res) => {
  try {
    const data = await getBookingDetails(req.params.bookingCode);
    res.json(ok(data));
  } catch (e: any) {
    res.status(400).json(fail(axiosMessage(e)));
  }
});


r.get("/bonton/initiate-amend/:bookingCode", async (req, res) => {
  try {
    const data = await getInitiateAmendment(req.params.bookingCode);  
    res.json(ok(data));
  } catch (e: any) {
    res.status(400).json(fail(axiosMessage(e)));
  }
});

r.post("/bonton/create-amend", async (req, res) => {
  try {
    const data = await createAmendment(req.body);

    // Bonton's amendment response uses `msg` (not `reason`)
    if (!data.status) {
      return res.status(400).json(fail(data.msg || "Amendment request failed", { amendmentCode: data.code }));
    }

    res.json(ok(data));
  } catch (e: any) {
    const errMsg = axiosMessage(e);
    console.error("[/bonton/create-amend] ❌ Error:", errMsg, "| errorCode:", e?.bontonErrorCode);
    res.status(400).json(fail(errMsg, { errorCode: e?.bontonErrorCode ?? "AMEND_FAILED" }));
  }
});

r.get("/bonton/airport-combo", async (req, res) => {
  try {
    const searchFor = String(req.query.SearchFor ?? "").trim();
    const data = await getAirportCombo(searchFor);
    res.json(ok(data));
  } catch (e: any) {
    res.status(400).json(fail(axiosMessage(e)));
  }
});

// r.post("/bonton/booking-save", async (req, res) => {
//   try {
//     const { BookingModel } = await import("../../models/booking.model.js");
//     const { bookingId, pnr, contactEmail, contactPhone, totalPaid,
//             flightItinerary, passengers, fare, segments, rawResponse } = req.body;

//     if (!bookingId || !pnr || !contactEmail) {
//       return res.status(400).json(fail("bookingId, pnr, and contactEmail are required"));
//     }

//     const booking = await BookingModel.findOneAndUpdate(
//       { bookingId },
//       { bookingId, pnr, contactEmail, contactPhone, totalPaid,
//         flightItinerary, passengers, fare, segments, rawResponse },
//       { upsert: true, new: true, setDefaultsOnInsert: true }
//     );

//     res.json(ok({ saved: true, id: booking._id }));
//   } catch (e: any) {
//     res.status(500).json(fail(e.message || "Failed to save booking"));
//   }
// });

// r.get("/bonton/booking/:bookingId", async (req, res) => {
//   try {
//     const { BookingModel } = await import("../../models/booking.model.js");
//     const booking = await BookingModel.findOne({ bookingId: req.params.bookingId });
//     if (!booking) return res.status(404).json(fail("Booking not found"));
//     res.json(ok(booking));
//   } catch (e: any) {
//     res.status(500).json(fail(e.message));
//   }
// });


r.get("/bonton/retrieve-amend/:referenceCode", async (req, res) => {
  try {
    const data = await getAmendmentDetails(req.params.referenceCode);
    res.json(ok(data));
  } catch (e: any) {
    res.status(400).json(fail(e.message));
  }
});


r.post("/bonton/accept-amend/:referenceCode", async (req, res) => {
  try {
    const data = await acceptAmendment(req.params.referenceCode);

    if (!data.status) {
      return res
        .status(400)
        .json(fail("Amendment could not be accepted", { referenceCode: req.params.referenceCode }));
    }

    res.json(ok(data));
  } catch (e: any) {
    const errMsg = axiosMessage(e);
    console.error("[/bonton/accept-amend] ❌ Error:", errMsg, "| errorCode:", e?.bontonErrorCode);
    res.status(400).json(fail(errMsg, { errorCode: e?.bontonErrorCode ?? "AMEND_ACCEPT_FAILED" }));
  }
});

r.post("/bonton/cancel-amend", async (req, res) => {
  try {
    const data = await cancelAmendment(req.body);

    if (!data.status) {
      return res
        .status(400)
        .json(fail("Amendment could not be cancelled", { referenceCode: req.body?.referenceCode }));
    }

    res.json(ok(data));
  } catch (e: any) {
    const errMsg = axiosMessage(e);
    console.error("[/bonton/cancel-amend] ❌ Error:", errMsg, "| errorCode:", e?.bontonErrorCode);
    res.status(400).json(fail(errMsg, { errorCode: e?.bontonErrorCode ?? "AMEND_CANCEL_FAILED" }));
  }
});





r.get("/calendar-prices", async (req, res) => {
  try {
    const from = String(req.query.from || "").toUpperCase().trim();
    const to = String(req.query.to || "").toUpperCase().trim();

    if (!from || !to) return res.status(400).json(fail("Query params 'from' and 'to' are required"));
    if (from === to) return res.status(400).json(fail("'from' and 'to' must be different airports"));

    const { data: raw } = await httpFlight.get<any>(
      "/flightapi/getDateWiseFares",
      {
        params: { from, to },
        headers: { Accept: "application/json" },
      },
    );

    const bontonPayload = raw?.data ?? raw ?? [];
    const rows = Array.isArray(bontonPayload)
      ? bontonPayload
      : bontonPayload && typeof bontonPayload === "object"
        ? Object.entries(bontonPayload).map(([date, value]) => ({ date, price: value }))
        : [];

    const priceMap: Record<string, number> = {};

    for (const item of rows) {
      if (!item || typeof item !== "object") continue;
      const date = String((item as any).date ?? "").trim();
      const price = Number((item as any).price ?? 0);
      if (!date || !Number.isFinite(price) || price <= 0) continue;
      priceMap[date] = price;
    }

    return res.json(ok(priceMap));
  } catch (e: any) {
    console.error("[calendar-prices] ❌ error:", axiosMessage(e));
    res.status(500).json(fail(axiosMessage(e) || "Failed to fetch calendar prices"));
  }
});

// r.get("/bonton/airports", (_req, res) => {
//   res.json(ok(getAirports()));
// });

// r.get("/bonton/airlines", (_req, res) => {
//   res.json(ok(getAirlines()));
// });

export default r;
