const Property = require("../models/Property");
const { forbidden } = require("../utils/apiResponse");

/**
 * Gates a route to pro plan only.
 * Works for:
 *  - Tenant tokens  → req.tenant.plan
 *  - Agent tokens   → look up tenant from req.agent.tenantId
 *  - Visitor tokens → look up tenant from the property the visitor belongs to
 */
const requirePro = async (req, res, next) => {
  try {
    let plan = null;

    if (req.tenant) {
      plan = req.tenant.plan;
    } else if (req.agent) {
      const Tenant = require("../models/Tenant");
      const tenant = await Tenant.findById(req.agent.tenantId).select("plan");
      plan = tenant?.plan;
    } else if (req.visitor) {
      // Visitor context: resolve tenant via property
      const Property = require("../models/Property");
      const Tenant = require("../models/Tenant");
      const property = await Property.findById(req.visitor.propertyId).select("tenantId");
      if (property) {
        const tenant = await Tenant.findById(property.tenantId).select("plan");
        plan = tenant?.plan;
      }
    }

    if (plan !== "pro") {
      return forbidden(res, "This feature requires a Pro plan");
    }
    next();
  } catch (err) {
    console.error("requirePro error:", err);
    return require("../utils/apiResponse").error(res, "Could not verify plan");
  }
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
