// Payment gateway service: PG charge breakdown + Razorpay order creation.
//
// Cart Value  = Actual Amount
// PG Charges  = 2.75% of Cart Value (configurable via PAYMENT_GATEWAY_PG_PCT)
// Total Value = Cart Value + PG Charges
//
// The amount always comes from the server — never trusted from the client.
// A Razorpay order is created for the Total Value only.

import { createRazorpayOrder, razorpayConfigured, razorpayKeyId } from "./sbtRazorpay.js";
import { pgChargePaise, parsePgPct, rupeesToPaise } from "./paymentRequestMath.js";
import logger from "../utils/logger.js";

const DEFAULT_PG_PCT = 2.75;

export function pgPct(): number {
  const raw = 2.75;
  //if (raw === undefined || raw === null || raw === "") return DEFAULT_PG_PCT;
  return parsePgPct(raw);
}

export interface PaymentBreakdown {
  cartValueInr: number;
  pgChargesInr: number;
  totalValueInr: number;
  cartValuePaise: number;
  pgChargesPaise: number;
  totalValuePaise: number;
}

export function calculateBreakdown(amountInr: number): PaymentBreakdown {
  const pct = pgPct();
  const cartValuePaise = rupeesToPaise(amountInr);
  const pgChargesPaise = pgChargePaise(cartValuePaise, pct);
  const totalValuePaise = cartValuePaise + pgChargesPaise;

  return {
    cartValueInr: cartValuePaise / 100,
    pgChargesInr: pgChargesPaise / 100,
    totalValueInr: totalValuePaise / 100,
    cartValuePaise,
    pgChargesPaise,
    totalValuePaise,
  };
}

export interface RazorpayOrderResult {
  orderId: string;
  amount: number; // paise (total value)
  currency: string;
  keyId: string;
  breakdown: PaymentBreakdown;
}

export async function createPaymentOrder(
  amountInr: number,
  receipt: string,
): Promise<RazorpayOrderResult> {
  if (!razorpayConfigured()) {
    throw new Error("Payment gateway not configured");
  }

  const breakdown = calculateBreakdown(amountInr);
  const order = await createRazorpayOrder(breakdown.totalValuePaise, receipt);

  if (!order?.id) {
    throw new Error("Razorpay order creation failed: no order id");
  }
  if (Number(order.amount) !== breakdown.totalValuePaise) {
    throw new Error(
      `Razorpay order amount mismatch: expected ${breakdown.totalValuePaise} paise, got ${order.amount}`,
    );
  }

  return {
    orderId: order.id,
    amount: breakdown.totalValuePaise,
    currency: order.currency || "INR",
    keyId: razorpayKeyId(),
    breakdown,
  };
}
