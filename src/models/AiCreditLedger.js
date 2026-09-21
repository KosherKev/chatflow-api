const mongoose = require("mongoose");

/**
 * Every change to Tenant.aiReplyCredits, one row each (AI plan A3). A `reply`
 * row is a reservation: it can be refunded exactly once (`refundedAt`).
 * Written only by aiCredits.service.
 */
const aiCreditLedgerSchema = new mongoose.Schema(
  {
    tenantId: { type: mongoose.Schema.Types.ObjectId, ref: "Tenant", required: true },
    delta: { type: Number, required: true }, // +N granted/refunded, -1 per reserved reply
    reason: { type: String, enum: ["purchase", "admin", "reply", "refund"], required: true },
    balanceAfter: { type: Number, required: true },
    ref: { type: String, default: null },      // conversation id, payment id, or reservation id (refund)
    actor: { type: String, default: null },
    note: { type: String, default: null, maxlength: 500 },
    refundedAt: { type: Date, default: null }, // set on a `reply` row once refunded
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);
aiCreditLedgerSchema.index({ tenantId: 1, createdAt: -1 });
// Backstop: one purchase grant per payment, whatever the callers do.
aiCreditLedgerSchema.index(
  { ref: 1 },
  { unique: true, partialFilterExpression: { reason: "purchase", ref: { $type: "string" } } }
);

module.exports = mongoose.model("AiCreditLedger", aiCreditLedgerSchema);
