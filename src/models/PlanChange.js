const mongoose = require("mongoose");

/**
 * Append-only audit log of every change to a tenant's plan / planExpiresAt
 * (Pass 3, PAYMENTS_PLAN.md §5–6). Written only by entitlement.service.setTenantPlan,
 * which is the single writer of those two fields.
 */
const planChangeSchema = new mongoose.Schema(
  {
    tenantId: { type: mongoose.Schema.Types.ObjectId, ref: "Tenant", required: true, index: true },
    from: {
      plan: { type: String, enum: ["free", "pro"] },
      planExpiresAt: { type: Date, default: null },
    },
    to: {
      plan: { type: String, enum: ["free", "pro"], required: true },
      planExpiresAt: { type: Date, default: null },
    },
    source: { type: String, enum: ["admin", "payment", "expiry-job"], required: true },
    actor: { type: String, default: null }, // e.g. "admin-token" now; an admin id later
    reason: { type: String, required: true, trim: true, maxlength: 500 },
    paymentId: { type: mongoose.Schema.Types.ObjectId, default: null }, // set by Phase 3.2
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

// A payment can extend a plan at most once — final backstop behind the
// applyClaimedAt guard in billing.service.
planChangeSchema.index(
  { paymentId: 1 },
  { unique: true, partialFilterExpression: { paymentId: { $type: "objectId" } } }
);

module.exports = mongoose.model("PlanChange", planChangeSchema);
