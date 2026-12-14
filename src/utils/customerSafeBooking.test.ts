import { describe, expect, it } from "vitest";
import { toCustomerSafeFlight } from "./customerSafeBooking.js";

describe("customer flight booking projection", () => {
  it("omits supplier names while exposing generic reference/reissue capabilities", () => {
    const flight = toCustomerSafeFlight({
      _id: "booking-id",
      provider: "BONTON",
      bookingId: "supplier-booking-id",
      bookingCode: "supplier-code",
      pnr: "",
    });

    expect(flight).not.toHaveProperty("provider");
    expect(flight.bookingReferenceOnly).toBe(true);
    expect(flight.canReissue).toBe(false);
  });
});
