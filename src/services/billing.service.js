/**
 * Checkout + fulfilment for Pro terms (PAYMENTS_PLAN.md §5–8).
 *
 * Invariants:
 *  - amounts come from server config, frozen on the Payment row; the client
 *    only ever names a term
 *  - entitlement is granted exactly once per Payment (claim → extend → mark)
 *  - the webhook and the manual refresh share one code path (handleOutcome)
 *  - plan/expiry are written only through entitlement.setTenantPlan
 */
const Payment = require("../models/Payment");
const Tenant = require("../models/Tenant");
const PlanChange = require("../models/PlanChange");
const Counter = require("../models/Counter");
const { getBillingConfig, TERM_MONTHS } = require("../config/billing");
const { getConduit, isConduitApiError } = require("./conduit.service");
const entitlement = require("./entitlement.service");

const INFLIGHT_MS = 10 * 60 * 1000;   // a payment younger than this blocks a second checkout
const CLAIM_STALE_MS = 2 * 60 * 1000; // an apply claim older than this may be retaken
const PENDING = ["initiated", "otp_required", "processing"];

class BillingError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/** Calendar-month add in UTC, clamped to month end (Jan 31 + 1m = Feb 28/29). */
const addMonths = (date, months) => {
  const d = new Date(date.getTime());
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d;
};

const paymentView = (p) => ({
  _id: p._id,
  kind: p.kind,
  term: p.term,
  amountPesewas: p.amountPesewas,
  currency: p.currency,
  method: p.method,
  network: p.network,
  phoneLast4: p.phoneLast4,
  status: p.status,
  checkoutUrl: p.checkoutUrl,
  failureReason: p.failureReason,
  receiptNo: p.receiptNo,
  createdAt: p.createdAt,
  paidAt: p.paidAt,
  planExpiresAtAfter: p.planExpiresAtAfter,
});

const getPlans = async (tenantId) => {
  const cfg = getBillingConfig();
  const tenant = await Tenant.findById(tenantId).select("plan planExpiresAt");
  return {
    available: cfg.ready,
    currency: cfg.currency,
    terms: Object.entries(cfg.prices).map(([term, amountPesewas]) => ({
      term, months: TERM_MONTHS[term], amountPesewas,
    })),
    methods: ["momo", ...(cfg.callbackUrl ? ["card"] : [])],
    current: {
      plan: tenant.plan,
      planExpiresAt: tenant.planExpiresAt || null,
      effectivePlan: entitlement.effectivePlan(tenant),
      proEndsAt: entitlement.proEndsAt(tenant),
    },
  };
};

// ─── Checkout ────────────────────────────────────────────────────────────────

const createCheckout = async ({ tenantId, agentId = null, term, method, phone, network, email, idempotencyKey }) => {
  const cfg = getBillingConfig();
  if (!cfg.ready) throw new BillingError(503, "BILLING_UNAVAILABLE", "Billing is not available right now");
  const amountPesewas = cfg.prices[term];
  if (!amountPesewas) throw new BillingError(400, "INVALID_TERM", "Unknown or unavailable term");
  if (method === "card" && !cfg.callbackUrl) throw new BillingError(400, "METHOD_UNAVAILABLE", "Card payments are not available");
  if (!idempotencyKey) throw new BillingError(400, "IDEMPOTENCY_KEY_REQUIRED", "Idempotency-Key header is required");

  const tenant = await Tenant.findById(tenantId).select("plan planExpiresAt");
  if (tenant.plan === "pro" && !tenant.planExpiresAt) {
    throw new BillingError(409, "ALREADY_PRO_NO_EXPIRY", "This account already has Pro with no expiry");
  }

  let payment = await Payment.findOne({ tenantId, idempotencyKey });
  if (payment) {
    if (payment.term !== term || payment.method !== method) {
      throw new BillingError(409, "IDEMPOTENCY_KEY_REUSED", "This Idempotency-Key was used for a different request");
    }
    if (payment.conduitRef || !PENDING.includes(payment.status)) return payment; // replay
  } else {
    const inflight = await Payment.findOne({
      tenantId, status: { $in: PENDING }, createdAt: { $gt: new Date(Date.now() - INFLIGHT_MS) },
    });
    if (inflight) {
      throw new BillingError(409, "PAYMENT_IN_PROGRESS", "You already have a payment in progress", { paymentId: inflight._id });
    }
    try {
      payment = await Payment.create({
        tenantId, paidByAgentId: agentId, term, amountPesewas, currency: cfg.currency, method,
        network: method === "momo" ? network : null,
        phoneLast4: method === "momo" ? String(phone).slice(-4) : null,
        idempotencyKey,
      });
    } catch (err) {
      if (err.code === 11000) {
        payment = await Payment.findOne({ tenantId, idempotencyKey });
        if (payment?.conduitRef) return payment;
      } else throw err;
    }
  }

  const { client } = await getConduit();
  const amount = payment.amountPesewas / 100; // Conduit takes major units
  const metadata = { paymentId: String(payment._id), tenantId: String(tenantId), term };
  const description = `ChatFlow Pro — ${TERM_MONTHS[term]} month${TERM_MONTHS[term] > 1 ? "s" : ""}`;
  try {
    if (method === "momo") {
      const r = await client.payments.initiateCharge(
        { phone, network, amount, currency: payment.currency, description, paymentType: cfg.paymentType, metadata },
        { idempotencyKey: `cf-${payment._id}` }
      );
      payment.conduitRef = r.ref;
      payment.providerRef = r.providerRef || null;
      payment.status = r.status === "otp_required" ? "otp_required" : "processing";
    } else {
      const sep = cfg.callbackUrl.includes("?") ? "&" : "?";
      const r = await client.payments.initiateCheckout(
        {
          amount, currency: payment.currency, email, description, paymentType: cfg.paymentType, metadata,
          callbackUrl: `${cfg.callbackUrl}${sep}paymentId=${payment._id}`,
        },
        { idempotencyKey: `cf-${payment._id}` }
      );
      payment.conduitRef = r.ref;
      payment.checkoutUrl = r.checkoutUrl;
      payment.status = "processing";
    }
    await payment.save();
    return payment;
  } catch (err) {
    if (await isConduitApiError(err)) {
      // 4xx = Conduit rejected the request. A 502 "Payment provider error: …"
      // = the provider (Paystack) refused the charge: verified against real
      // Conduit, which records that transaction as `failed` and replays the same
      // error for the same idempotency key. Both are definitive, so mark the
      // payment failed (a retry needs a fresh checkout) instead of leaving it
      // `initiated` and blocking the tenant for the in-flight window.
      const providerRefused = err.status === 502 && /^Payment provider error/i.test(String(err.message));
      if ((err.status >= 400 && err.status < 500) || providerRefused) {
        console.error(
          `billing: Conduit refused payment ${payment._id}: status=${err.status} message=${err.message} ` +
          `correlationId=${err.correlationId ?? "n/a"}`
        );
        payment.status = "failed";
        payment.failureReason = String(err.message).slice(0, 300);
        await payment.save();
        const userMessage = providerRefused
          ? "The payment provider couldn't start this payment. Check the mobile money number and network, then try again."
          : `The payment provider rejected this request: ${err.message}`;
        throw new BillingError(422, "PAYMENT_REJECTED", userMessage, {
          paymentId: payment._id, ...(err.correlationId ? { correlationId: err.correlationId } : {}),
        });
      }
    }
    // Network error / 5xx: outcome unknown. Row stays `initiated`; retrying with
    // the same Idempotency-Key re-sends the same Conduit idempotency key, so it
    // cannot double-charge. Log what actually happened (Conduit's correlationId
    // lets its logs be matched) — without it a provider-side misconfiguration
    // looks identical to a network blip.
    console.error(
      `billing: Conduit call failed for payment ${payment._id}: status=${err.status ?? "n/a"} ` +
      `message=${err.message} correlationId=${err.correlationId ?? "n/a"}`
    );
    throw new BillingError(502, "PROVIDER_UNAVAILABLE", "Couldn't reach the payment provider. Please retry.", {
      retryable: true, paymentId: payment._id, ...(err.correlationId ? { correlationId: err.correlationId } : {}),
    });
  }
};

const submitOtp = async ({ tenantId, paymentId, otpCode }) => {
  const payment = await Payment.findOne({ _id: paymentId, tenantId });
  if (!payment) throw new BillingError(404, "NOT_FOUND", "Payment not found");
  if (payment.status !== "otp_required" || !payment.conduitRef) {
    throw new BillingError(409, "OTP_NOT_EXPECTED", "This payment isn't waiting for an OTP");
  }
  const { client } = await getConduit();
  try {
    await client.payments.submitOtp(payment.conduitRef, otpCode);
  } catch (err) {
    if (await isConduitApiError(err)) {
      if (err.code === "INVALID_OTP") throw new BillingError(422, "INVALID_OTP", "That code is incorrect. Please try again.");
      if (err.status >= 400 && err.status < 500) throw new BillingError(422, "OTP_REJECTED", err.message);
    }
    throw new BillingError(502, "PROVIDER_UNAVAILABLE", "Couldn't reach the payment provider. Please retry.", { retryable: true });
  }
  payment.status = "processing";
  await payment.save();
  return payment;
};

// ─── Fulfilment ──────────────────────────────────────────────────────────────

/**
 * Grant the entitlement for a completed payment — exactly once. Safe to call
 * concurrently and repeatedly (duplicate webhooks, manual refresh, a retry
 * after a crash mid-way).
 */
const applyPayment = async (paymentId) => {
  const now = new Date();
  // 1. Atomic claim. Only one caller gets the row back.
  const claimed = await Payment.findOneAndUpdate(
    {
      _id: paymentId,
      appliedAt: null,
      $or: [{ applyClaimedAt: null }, { applyClaimedAt: { $lt: new Date(now.getTime() - CLAIM_STALE_MS) } }],
    },
    { $set: { applyClaimedAt: now, status: "completed", paidAt: now, failureReason: null } },
    { new: true }
  );
  if (!claimed) return { applied: false, payment: await Payment.findById(paymentId) };

  // 2. Extend the plan — unless a previous (crashed) attempt already did.
  const already = await PlanChange.findOne({ paymentId: claimed._id });
  let planExpiresAtAfter = already?.to?.planExpiresAt || null;
  let note = null;

  if (!already) {
    const tenant = await Tenant.findById(claimed.tenantId).select("plan planExpiresAt");
    if (tenant.plan === "pro" && !tenant.planExpiresAt) {
      note = "Tenant has Pro with no expiry; payment recorded but plan not changed";
      planExpiresAtAfter = null;
    } else {
      // Stack on a still-running term; otherwise start from now (inside the
      // grace window the old term is treated as ended, so no free days are added).
      const base = tenant.plan === "pro" && tenant.planExpiresAt && tenant.planExpiresAt > now ? tenant.planExpiresAt : now;
      planExpiresAtAfter = addMonths(base, TERM_MONTHS[claimed.term]);
      await entitlement.setTenantPlan({
        tenantId: claimed.tenantId, plan: "pro", planExpiresAt: planExpiresAtAfter,
        source: "payment", actor: `payment:${claimed._id}`, paymentId: claimed._id,
        reason: `Pro ${claimed.term} purchase via ${claimed.method} (conduit ref ${claimed.conduitRef})`,
      });
    }
  }

  // 3. Mark applied + issue a receipt number.
  const year = now.getUTCFullYear();
  const receiptNo = claimed.receiptNo || `CF-${year}-${String(await Counter.next(`receipt-${year}`)).padStart(6, "0")}`;
  const payment = await Payment.findByIdAndUpdate(
    claimed._id,
    { $set: { appliedAt: new Date(), planExpiresAtAfter, receiptNo, note } },
    { new: true }
  );
  return { applied: true, payment };
};

/** Shared by the webhook and the manual refresh. */
const handleOutcome = async (payment, { status, amount, currency }) => {
  if (status === "completed") {
    const amountMatches = Math.round(Number(amount) * 100) === payment.amountPesewas;
    if (!amountMatches || currency !== payment.currency) {
      if (payment.status !== "completed") {
        payment.status = "needs_review";
        payment.note = `Conduit reported ${amount} ${currency}; expected ${payment.amountPesewas / 100} ${payment.currency}`;
        await payment.save();
      }
      console.error(`billing: amount/currency mismatch on payment ${payment._id}`);
      return { applied: false, mismatch: true, payment };
    }
    return applyPayment(payment._id);
  }
  if (status === "failed") {
    const updated = await Payment.findOneAndUpdate(
      { _id: payment._id, status: { $in: PENDING } },
      { $set: { status: "failed", failureReason: "Payment failed or was declined" } },
      { new: true }
    );
    return { applied: false, payment: updated || (await Payment.findById(payment._id)) };
  }
  return { applied: false, payment };
};

/**
 * Ask Conduit for a payment's current state and apply it. NOTE: for Paystack
 * MoMo, Conduit only finalizes a `processing` payment when Paystack's webhook
 * reaches it or when this status endpoint is polled (which verifies with Paystack
 * and then fires our webhook) — so polling is what makes payments complete when
 * nothing else does. Verified live; see PROGRESS.md.
 * Throws BillingError(502) when Conduit is unreachable.
 */
const pollPayment = async (payment) => {
  const { client } = await getConduit();
  let r;
  try {
    r = await client.payments.getStatus(payment.conduitRef);
  } catch (err) {
    console.error(`billing: status poll failed for payment ${payment._id}: status=${err.status ?? "n/a"} message=${err.message}`);
    throw new BillingError(502, "PROVIDER_UNAVAILABLE", "Couldn't reach the payment provider. Please retry.", { retryable: true });
  }
  return handleOutcome(payment, { status: r.status, amount: r.amount, currency: r.currency });
};

/** Tenant-facing refresh (client fallback if a webhook is late). */
const refreshPayment = async ({ tenantId, paymentId }) => {
  const payment = await Payment.findOne({ _id: paymentId, tenantId });
  if (!payment) throw new BillingError(404, "NOT_FOUND", "Payment not found");
  if (!payment.conduitRef || !PENDING.includes(payment.status)) return payment;
  return (await pollPayment(payment)).payment;
};

module.exports = {
  BillingError, addMonths, paymentView, getPlans, createCheckout, submitOtp,
  applyPayment, handleOutcome, pollPayment, refreshPayment, PENDING, CLAIM_STALE_MS, INFLIGHT_MS,
};
