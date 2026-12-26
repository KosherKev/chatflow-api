/**
 * Single source of truth for "is this tenant Pro right now?" (Pass 3,
 * PAYMENTS_PLAN.md §5). Every plan check in the API goes through here so
 * expiry and grace are enforced in one place, and setTenantPlan is the only
 * writer of Tenant.plan / Tenant.planExpiresAt.
 *
 * Semantics:
 *  - plan "pro" + planExpiresAt null  → manually granted, never expires
 *  - plan "pro" + planExpiresAt set   → Pro until planExpiresAt + GRACE
 *  - anything else                    → free
 * Grace (default 3 days, ENTITLEMENT_GRACE_DAYS) covers MoMo settlement delays
 * and late renewals; Pro features stay on through it.
 */
const Tenant = require("../models/Tenant");
const PlanChange = require("../models/PlanChange");

const DAY_MS = 24 * 60 * 60 * 1000;
const graceMs = () => {
  const d = Number(process.env.ENTITLEMENT_GRACE_DAYS);
  return (Number.isFinite(d) && d >= 0 ? d : 3) * DAY_MS;
};

/** When Pro features switch off for this tenant, or null if never/not Pro. */
const proEndsAt = (tenant) => {
  if (!tenant || tenant.plan !== "pro" || !tenant.planExpiresAt) return null;
  return new Date(new Date(tenant.planExpiresAt).getTime() + graceMs());
};

const isProActive = (tenant, now = new Date()) => {
  if (!tenant || tenant.plan !== "pro") return false;
  if (!tenant.planExpiresAt) return true;
  return proEndsAt(tenant).getTime() > now.getTime();
};

const effectivePlan = (tenant, now) => (isProActive(tenant, now) ? "pro" : "free");

/** Load just what's needed to decide the plan for a tenant id. */
const getTenantForPlan = (tenantId) => Tenant.findById(tenantId).select("plan planExpiresAt");

const getEffectivePlan = async (tenantId, now) => effectivePlan(await getTenantForPlan(tenantId), now);

/**
 * Resolve the effective plan for whoever made the request: an owner
 * (req.tenant), an agent (req.agent → their tenant), or a visitor (→ the
 * property's tenant). Never trusts a plan string on the request itself for
 * agents — that was the source of the "admin agents count as Free" bug.
 */
const getEffectivePlanForRequest = async (req) => {
  if (req.tenant) return effectivePlan(req.tenant);
  if (req.agent) return getEffectivePlan(req.agent.tenantId);
  if (req.visitor) {
    const Property = require("../models/Property");
    const property = await Property.findById(req.visitor.propertyId).select("tenantId");
    if (property) return getEffectivePlan(property.tenantId);
  }
  return "free";
};

/**
 * The ONLY writer of Tenant.plan / planExpiresAt. Records a PlanChange row.
 * Returns { tenant, change } (change is null if nothing actually changed).
 */
const setTenantPlan = async ({ tenantId, plan, planExpiresAt = null, source, actor = null, reason, paymentId = null }) => {
  if (!["free", "pro"].includes(plan)) throw new Error("Invalid plan");
  if (!reason || !String(reason).trim()) throw new Error("A reason is required");
  const expiry = plan === "pro" && planExpiresAt ? new Date(planExpiresAt) : null;
  if (expiry && Number.isNaN(expiry.getTime())) throw new Error("Invalid planExpiresAt");

  const before = await Tenant.findById(tenantId).select("plan planExpiresAt");
  if (!before) return { tenant: null, change: null };

  const unchanged =
    before.plan === plan &&
    (before.planExpiresAt ? before.planExpiresAt.getTime() : null) === (expiry ? expiry.getTime() : null);
  if (unchanged) return { tenant: before, change: null };

  const tenant = await Tenant.findByIdAndUpdate(
    tenantId,
    { plan, planExpiresAt: expiry },
    { returnDocument: "after" }
  ).select("plan planExpiresAt");

  const change = await PlanChange.create({
    tenantId,
    from: { plan: before.plan, planExpiresAt: before.planExpiresAt || null },
    to: { plan, planExpiresAt: expiry },
    source,
    actor,
    reason: String(reason).trim(),
    paymentId,
  });
  return { tenant, change };
};

module.exports = {
  isProActive,
  effectivePlan,
  proEndsAt,
  getEffectivePlan,
  getEffectivePlanForRequest,
  setTenantPlan,
  graceMs,
};
