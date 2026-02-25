const { forbidden } = require("../utils/apiResponse");
const Property = require("../models/Property");

/**
 * Gates a route to pro plan only.
 * Usage: router.post("/route", protect, requirePro, controller)
 */
const requirePro = (req, res, next) => {
  const plan = req.tenant?.plan || null;

  // Agents don't have a plan directly — resolve from their tenant
  // (For agent requests, tenantId is on req.agent.tenantId — handled by requireTenantMatch)
  if (plan !== "pro") {
    return forbidden(res, "This feature requires a Pro plan");
  }
  next();
};

/**
 * Checks that the tenant has not exceeded their property limit.
 * Free plan: max 1 property
 * Pro plan: unlimited
 *
 * Usage: router.post("/", protect, checkPropertyLimit, controller)
 */
const checkPropertyLimit = async (req, res, next) => {
  try {
    // Resolve tenantId: could be owner (req.tenant) or agent (req.agent.tenantId)
    const tenantId = req.tenant?._id || req.agent?.tenantId;
    const plan = req.tenant?.plan || "free";

    if (plan === "pro") return next(); // no limit

    const count = await Property.countDocuments({ tenantId, isActive: true });
    if (count >= 1) {
      return forbidden(
        res,
        "Free plan allows only 1 property. Upgrade to Pro for unlimited properties."
      );
    }
    next();
  } catch (err) {
    console.error("checkPropertyLimit error:", err);
    return require("../utils/apiResponse").error(res, "Could not verify property limit");
  }
};

/**
 * Checks that the tenant has not exceeded their agent limit.
 * Free plan: max 3 agents (including owner)
 * Pro plan: unlimited
 */
const checkAgentLimit = async (req, res, next) => {
  try {
    const tenantId = req.tenant?._id || req.agent?.tenantId;
    const plan = req.tenant?.plan || "free";

    if (plan === "pro") return next();

    const Agent = require("../models/Agent");
    const count = await Agent.countDocuments({ tenantId, status: { $ne: "suspended" } });
    if (count >= 3) {
      return forbidden(
        res,
        "Free plan allows up to 3 agents. Upgrade to Pro for unlimited agents."
      );
    }
    next();
  } catch (err) {
    console.error("checkAgentLimit error:", err);
    return require("../utils/apiResponse").error(res, "Could not verify agent limit");
  }
};

module.exports = { requirePro, checkPropertyLimit, checkAgentLimit };
