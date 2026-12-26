const { requireVerifiedEmail } = require("../services/emailVerification.service");
const express = require("express");
const rateLimit = require("express-rate-limit");
const { body, param, header } = require("express-validator");
const router = express.Router();
const { protect, restrictTo } = require("../middleware/auth.middleware");
const billingController = require("../controllers/billing.controller");

// Charging is abuse-prone (a charge prompt lands on a stranger's phone), so
// budget it per TENANT, not per IP. Default 10 checkouts/hour.
const checkoutLimiter = rateLimit({
  windowMs: Number(process.env.RATE_LIMIT_CHECKOUT_WINDOW_MS) || 60 * 60 * 1000,
  max: Number(process.env.RATE_LIMIT_CHECKOUT_MAX) || 10,
  keyGenerator: (req) => String(req.tenant?._id || req.agent?.tenantId || "anon"),
  validate: { keyGeneratorIpFallback: false },
  handler: (req, res) =>
    res.status(429).json({ status: "error", message: "Too many payment attempts. Please try again later." }),
});

router.use(protect, restrictTo("owner", "admin"));

// GET /api/v1/billing/ai-credits — AI reply credit balance + recent ledger
router.get("/ai-credits", billingController.aiCreditsInfo);

// POST /api/v1/billing/ai-credits/checkout — buy an AI credit pack (Pro only). Same
// Idempotency-Key + per-tenant checkout limit as Pro terms.
router.post(
  "/ai-credits/checkout",
  requireVerifiedEmail("buy AI credits"),
  checkoutLimiter,
  [
    header("idempotency-key").isString().isLength({ min: 8, max: 100 }).withMessage("Idempotency-Key header (8–100 chars) is required"),
    body("packId").isString().matches(/^[a-z0-9_-]{1,32}$/).withMessage("packId is required"),
    body("method").isIn(["momo", "card"]).withMessage("method must be momo or card"),
    body("phone").if(body("method").equals("momo")).matches(/^[0-9+]{9,15}$/).withMessage("A valid mobile money number is required"),
    body("network").if(body("method").equals("momo")).isIn(["MTN", "TELECEL", "AT"]).withMessage("network must be MTN, TELECEL or AT"),
  ],
  billingController.checkoutCredits
);

// GET /api/v1/billing/plans — price list + current plan
router.get("/plans", billingController.getPlans);

// POST /api/v1/billing/checkout — Idempotency-Key header required
router.post(
  "/checkout",
  requireVerifiedEmail("change your plan"),
  checkoutLimiter,
  [
    header("idempotency-key").isString().isLength({ min: 8, max: 100 }).withMessage("Idempotency-Key header (8–100 chars) is required"),
    body("term").isIn(["1m", "3m", "12m"]).withMessage("term must be 1m, 3m or 12m"),
    body("method").isIn(["momo", "card"]).withMessage("method must be momo or card"),
    body("phone").if(body("method").equals("momo")).matches(/^[0-9+]{9,15}$/).withMessage("A valid mobile money number is required"),
    body("network").if(body("method").equals("momo")).isIn(["MTN", "TELECEL", "AT"]).withMessage("network must be MTN, TELECEL or AT"),
  ],
  billingController.checkout
);

// POST /api/v1/billing/checkout/:paymentId/otp — MoMo OTP edge case
router.post(
  "/checkout/:paymentId/otp",
  [param("paymentId").isMongoId(), body("otpCode").isString().matches(/^[0-9]{4,8}$/).withMessage("otpCode must be 4–8 digits")],
  billingController.submitOtp
);

// GET /api/v1/billing/payments — history (receipts)
router.get("/payments", billingController.listPayments);
router.get("/payments/:paymentId", [param("paymentId").isMongoId()], billingController.getPayment);

// POST /api/v1/billing/payments/:paymentId/refresh — poll Conduit if a webhook is late
router.post("/payments/:paymentId/refresh", [param("paymentId").isMongoId()], billingController.refresh);

module.exports = router;
