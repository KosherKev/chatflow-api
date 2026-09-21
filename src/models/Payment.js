const mongoose = require("mongoose");

/**
 * ChatFlow-side order record for a Pro purchase (PAYMENTS_PLAN.md §4).
 * Conduit holds the money record; this row is what entitlement is granted
 * against, exactly once (see applyClaimedAt / appliedAt).
 */
const paymentSchema = new mongoose.Schema(
  {
    tenantId: { type: mongoose.Schema.Types.ObjectId, ref: "Tenant", required: true, index: true },
    paidByAgentId: { type: mongoose.Schema.Types.ObjectId, ref: "Agent", default: null },
    kind: { type: String, enum: ["pro_term", "ai_credits"], default: "pro_term" },
    term: { type: String, enum: ["1m", "3m", "12m"], required: function () { return this.kind === "pro_term"; } },
    // ai_credits only: which pack, and the credit count frozen from config at creation.
    packId: { type: String, default: null },
    credits: { type: Number, default: null, validate: (v) => v == null || (Number.isInteger(v) && v > 0) },
    creditsBalanceAfter: { type: Number, default: null },
    // Integer pesewas, frozen from server-side config at creation. Never client-supplied.
    amountPesewas: { type: Number, required: true, min: 1, validate: Number.isInteger },
    currency: { type: String, required: true },
    method: { type: String, enum: ["momo", "card"], required: true },
    network: { type: String, default: null },
    phoneLast4: { type: String, default: null }, // never store the full number
    conduitRef: { type: String, default: null, index: true },
    providerRef: { type: String, default: null },
    checkoutUrl: { type: String, default: null },
    status: {
      type: String,
      enum: ["initiated", "otp_required", "processing", "completed", "failed", "expired", "needs_review"],
      default: "initiated",
    },
    failureReason: { type: String, default: null },
    idempotencyKey: { type: String, required: true },
    // Exactly-once entitlement: claim → (extend plan) → appliedAt.
    applyClaimedAt: { type: Date, default: null },
    appliedAt: { type: Date, default: null },
    paidAt: { type: Date, default: null },
    planExpiresAtAfter: { type: Date, default: null },
    receiptNo: { type: String, default: null },
    note: { type: String, default: null },
  },
  { timestamps: true }
);

paymentSchema.index({ tenantId: 1, idempotencyKey: 1 }, { unique: true });

module.exports = mongoose.model("Payment", paymentSchema);
