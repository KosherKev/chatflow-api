const mongoose = require("mongoose");
const { validationResult } = require("express-validator");
const Tenant = require("../models/Tenant");
const PlanChange = require("../models/PlanChange");
const Payment = require("../models/Payment");
const aiCredits = require("../services/aiCredits.service");
const entitlement = require("../services/entitlement.service");
const { success, error, badRequest, notFound } = require("../utils/apiResponse");

const { emailFilter } = require("../utils/email");

const planView = (t) => ({
  plan: t.plan,
  planExpiresAt: t.planExpiresAt || null,
  effectivePlan: entitlement.effectivePlan(t),
  proEndsAt: entitlement.proEndsAt(t),
});

const findTenants = async (req, res) => {
  try {
    const email = String(req.query.email || "").trim();
    if (!email) return badRequest(res, "email query is required");
    const filter = emailFilter(email);
    if (!filter) return success(res, { tenants: [] });
    const tenants = await Tenant.find(filter).select("name email plan planExpiresAt isActive createdAt").limit(10);
    return success(res, { tenants: tenants.map((t) => ({ _id: t._id, name: t.name, email: t.email, ...planView(t) })) });
  } catch (err) {
    console.error("admin findTenants error:", err);
    return error(res);
  }
};

const getTenantBilling = async (req, res) => {
  try {
    const { tenantId } = req.params;
    if (!mongoose.isValidObjectId(tenantId)) return badRequest(res, "Invalid tenant id");
    const tenant = await Tenant.findById(tenantId).select("name email plan planExpiresAt");
    if (!tenant) return notFound(res, "Tenant not found");
    const changes = await PlanChange.find({ tenantId }).sort({ createdAt: -1 }).limit(50);
    const payments = await Payment.find({ tenantId }).sort({ createdAt: -1 }).limit(50);
    return success(res, {
      tenant: { _id: tenant._id, name: tenant.name, email: tenant.email, ...planView(tenant) },
      planChanges: changes,
      payments,
      aiCredits: { balance: await aiCredits.getBalance(tenantId), ledger: await aiCredits.recentLedger(tenantId, 50) },
    });
  } catch (err) {
    console.error("admin getTenantBilling error:", err);
    return error(res);
  }
};

const setTenantPlan = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return badRequest(res, "Validation failed", errors.array());
    const { tenantId } = req.params;
    if (!mongoose.isValidObjectId(tenantId)) return badRequest(res, "Invalid tenant id");

    const { plan, planExpiresAt = null, reason } = req.body;
    const { tenant, change } = await entitlement.setTenantPlan({
      tenantId, plan, planExpiresAt, source: "admin", actor: req.adminActor, reason,
    });
    if (!tenant) return notFound(res, "Tenant not found");
    return success(res, { tenant: { _id: tenant._id, ...planView(tenant) }, changed: !!change, change }, "Plan updated");
  } catch (err) {
    console.error("admin setTenantPlan error:", err);
    return error(res);
  }
};

// POST /admin/tenants/:tenantId/ai-credits { amount, reason } — grant (+) or remove (−) AI reply credits.
const adjustAiCredits = async (req, res) => {
  try {
    const { tenantId } = req.params;
    if (!mongoose.isValidObjectId(tenantId)) return badRequest(res, "Invalid tenant id");
    const { amount, reason } = req.body;
    if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > 1000000) return badRequest(res, "amount must be a non-zero integer (max 1,000,000)");
    if (typeof reason !== "string" || !reason.trim()) return badRequest(res, "reason is required");
    if (!(await Tenant.exists({ _id: tenantId }))) return notFound(res, "Tenant not found");
    const r = await aiCredits.adjust(tenantId, amount, { reason: "admin", actor: req.adminActor, note: reason.trim().slice(0, 500) });
    if (!r.ok) return badRequest(res, "That would take the balance below zero");
    return success(res, { balance: r.balance }, "AI credits updated");
  } catch (err) {
    console.error("admin adjustAiCredits error:", err);
    return error(res);
  }
};

module.exports = { findTenants, getTenantBilling, setTenantPlan, adjustAiCredits };
