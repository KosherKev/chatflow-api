/**
 * Agent ↔ Property scoping (audit F-22, Pro plan only).
 *
 * An agent with a non-empty `propertyIds` may only be ASSIGNED conversations
 * for those properties. They can still SEE every property's conversations
 * (cross-property coverage), so this is an assignment guard, never an inbox
 * filter. Empty/unset `propertyIds` = all properties, so existing tenants are
 * unaffected. Scoping is inert unless the tenant is on the Pro plan.
 */
const Agent = require("../models/Agent");
const Tenant = require("../models/Tenant");
const Property = require("../models/Property");

const CODES = {
  AGENT_NOT_FOUND: "AGENT_NOT_FOUND",
  AGENT_NOT_SCOPED_TO_PROPERTY: "AGENT_NOT_SCOPED_TO_PROPERTY",
};

/**
 * @returns {Promise<{ok: true, agent}|{ok: false, code, message, status}>}
 */
const checkAgentAssignable = async ({ agentId, tenantId, propertyId }) => {
  const agent = await Agent.findOne({ _id: agentId, tenantId, status: "active" });
  if (!agent) {
    return { ok: false, status: 404, code: CODES.AGENT_NOT_FOUND, message: "Agent not found or not active" };
  }

  const scope = (agent.propertyIds || []).map(String);
  if (scope.length === 0 || !propertyId) return { ok: true, agent };
  if (scope.includes(String(propertyId))) return { ok: true, agent };

  const tenant = await Tenant.findById(tenantId).select("plan");
  if (tenant?.plan !== "pro") return { ok: true, agent }; // scoping is a Pro feature

  const property = await Property.findById(propertyId).select("name");
  const allowed = await Property.find({ _id: { $in: scope } }).select("name");
  return {
    ok: false,
    status: 403,
    code: CODES.AGENT_NOT_SCOPED_TO_PROPERTY,
    message:
      `${agent.name} isn't assigned to ${property?.name || "this property"}, so they can view ` +
      `this conversation but can't be assigned to it. They are scoped to: ` +
      `${allowed.map((p) => p.name).join(", ") || "other properties"}.`,
    agent,
  };
};

module.exports = { checkAgentAssignable, CODES };
