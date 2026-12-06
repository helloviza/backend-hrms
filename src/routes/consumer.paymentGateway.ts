// Payment gateway endpoints for the consumer-facing payment popup.
//
// POST /api/consumer/payment-gateway/calculate  →  cart value, PG charges, total
// POST /api/consumer/payment-gateway/order      →  Razorpay order for total value
//
// The amount is always validated server-side; the client never sets the total.
// Protected by requireConsumer (sets req.consumer, never req.user).

import { Router } from "express";
import { requireConsumer } from "../middleware/requireConsumer.js";
import { calculateBreakdown, createPaymentOrder } from "../services/paymentGateway.js";
import logger from "../utils/logger.js";

const router = Router();
router.use(requireConsumer);

router.post("/calculate", async (req, res) => {
  try {
    const { amount } = req.body ?? {};
    const amountInr = Number(amount);
    if (!Number.isFinite(amountInr) || amountInr <= 0) {
      return res.status(400).json({ error: "A valid amount is required" });
    }

    const breakdown = calculateBreakdown(amountInr);
    return res.json({ ok: true, breakdown });
  } catch (err: any) {
    logger.error("[paymentGateway] calculate failed", { error: err?.message });
    return res.status(500).json({ error: "Calculation failed" });
  }
});

router.post("/order", async (req, res) => {
  try {
    const { amount } = req.body ?? {};
    const amountInr = Number(amount);
    if (!Number.isFinite(amountInr) || amountInr <= 0) {
      return res.status(400).json({ error: "A valid amount is required" });
    }

    const receipt = `pg_${req.consumer.id}_${Date.now()}`;
    const result = await createPaymentOrder(amountInr, receipt);

    return res.json({
      ok: true,
      orderId: result.orderId,
      amount: result.amount,
      currency: result.currency,
      keyId: result.keyId,
      breakdown: result.breakdown,
    });
  } catch (err: any) {
    logger.error("[paymentGateway] order failed", { error: err?.message });
    if (err?.message === "Payment gateway not configured") {
      return res.status(503).json({ error: "Online payment isn't switched on yet." });
    }
    return res.status(500).json({ error: "Payment order creation failed" });
  }
});

export default router;
