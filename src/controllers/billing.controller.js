const { validationResult } = require("express-validator");
const Payment = require("../models/Payment");
const Tenant = require("../models/Tenant");
const billing = require("../services/billing.service");
const { success, error, badRequest, notFound } = require("../utils/apiResponse");

const resolveTenantId = (req) => (req.tenant?._id || req.agent?.tenantId).toString();

const fail = (res, err) => {
  if (err instanceof billing.BillingError) {
    return res.status(err.status).json({ status: "error", code: err.code, message: err.message, ...err.extra });
  }
  console.error("billing error:", err);
  return error(res);
};

const getPlans = async (req, res) => {
  try {
    return success(res, await billing.getPlans(resolveTenantId(req)));
  } catch (err) {
    return fail(res, err);
  }
};

const checkout = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return badRequest(res, "Validation failed", errors.array());
    const tenantId = resolveTenantId(req);
    const { term, method, phone, network } = req.body;
    const email = req.tenant?.email || (await Tenant.findById(tenantId).select("email"))?.email;
    const payment = await billing.createCheckout({
      tenantId, agentId: req.agent?._id || null, term, method, phone, network, email,
      idempotencyKey: req.headers["idempotency-key"],
    });
    return success(res, { payment: billing.paymentView(payment) }, "Checkout started", 201);
  } catch (err) {
    return fail(res, err);
  }
};

// POST /billing/ai-credits/checkout — buy a credit pack (Pro only; enforced in the service)
const checkoutCredits = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return badRequest(res, "Validation failed", errors.array());
    const tenantId = resolveTenantId(req);
    const { packId, method, phone, network } = req.body;
    const email = req.tenant?.email || (await Tenant.findById(tenantId).select("email"))?.email;
    const payment = await billing.createCheckout({
      tenantId, agentId: req.agent?._id || null, kind: "ai_credits", packId, method, phone, network, email,
      idempotencyKey: req.headers["idempotency-key"],
    });
    return success(res, { payment: billing.paymentView(payment) }, "Checkout started", 201);
  } catch (err) {
    return fail(res, err);
  }
};

const submitOtp = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return badRequest(res, "Validation failed", errors.array());
    const payment = await billing.submitOtp({
      tenantId: resolveTenantId(req), paymentId: req.params.paymentId, otpCode: req.body.otpCode,
    });
    return success(res, { payment: billing.paymentView(payment) }, "OTP accepted");
  } catch (err) {
    return fail(res, err);
  }
};

const listPayments = async (req, res) => {
  try {
    const payments = await Payment.find({ tenantId: resolveTenantId(req) }).sort({ createdAt: -1 }).limit(50);
    return success(res, { payments: payments.map(billing.paymentView) });
  } catch (err) {
    return fail(res, err);
  }
};

const getPayment = async (req, res) => {
  try {
    const p = await Payment.findOne({ _id: req.params.paymentId, tenantId: resolveTenantId(req) });
    if (!p) return notFound(res, "Payment not found");
    return success(res, { payment: billing.paymentView(p) });
  } catch (err) {
    return fail(res, err);
  }
};

const refresh = async (req, res) => {
  try {
    const p = await billing.refreshPayment({ tenantId: resolveTenantId(req), paymentId: req.params.paymentId });
    return success(res, { payment: billing.paymentView(p) });
  } catch (err) {
    return fail(res, err);
  }
};

const aiCreditsInfo = async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const aiCredits = require("../services/aiCredits.service");
    const ledger = await aiCredits.recentLedger(tenantId, 20);
    const offer = await billing.getAiCreditsOffer(tenantId);
    return success(res, {
      ...offer, // balance, packs, canPurchase, lowBalanceThreshold, currency
      ledger: ledger.map((l) => ({ delta: l.delta, reason: l.reason, balanceAfter: l.balanceAfter, note: l.note, createdAt: l.createdAt })),
    });
  } catch (err) {
    return fail(res, err);
  }
};

module.exports = { aiCreditsInfo, checkoutCredits, getPlans, checkout, submitOtp, listPayments, getPayment, refresh };
