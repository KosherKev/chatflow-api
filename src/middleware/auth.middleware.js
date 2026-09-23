const { verifyAccessToken } = require("../utils/jwt");
const { unauthorized } = require("../utils/apiResponse");
const Tenant = require("../models/Tenant");
const Agent = require("../models/Agent");

/**
 * Protect routes — verifies JWT and attaches user to req
 * Works for both Tenants (owners) and Agents
 */
const protect = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return unauthorized(res, "No token provided");
    }

    const token = authHeader.split(" ")[1];
    const decoded = verifyAccessToken(token);
    // One-time tokens (reset/invite) share the access secret — never a session.
    if (decoded.purpose !== undefined) return unauthorized(res, "Invalid token type");

    // decoded.type tells us if this is a tenant or agent token
    if (decoded.type === "tenant") {
      const tenant = await Tenant.findById(decoded.id).select("+tokenVersion");
      if (!tenant) return unauthorized(res, "Account not found");
      if (!tenant.isActive) return unauthorized(res, "Account is deactivated");
      if (tenant.tokenVersion !== decoded.tokenVersion) {
        return unauthorized(res, "Session expired. Please login again");
      }

      req.tenant = tenant;
      req.userType = "tenant";
      req.userId = tenant._id;
    } else if (decoded.type === "agent") {
      const agent = await Agent.findById(decoded.id).select("+tokenVersion");
      if (!agent) return unauthorized(res, "Agent account not found");
      if (agent.status !== "active") return unauthorized(res, "Agent account is not active");
      if (agent.tokenVersion !== decoded.tokenVersion) {
        return unauthorized(res, "Session expired. Please login again");
      }

      req.agent = agent;
      req.userType = "agent";
      req.userId = agent._id;
      req.tenantId = agent.tenantId;
    } else {
      return unauthorized(res, "Invalid token type");
    }

    next();
  } catch (err) {
    if (err.name === "TokenExpiredError") {
      return unauthorized(res, "Token expired");
    }
    if (err.name === "JsonWebTokenError") {
      return unauthorized(res, "Invalid token");
    }
    return unauthorized(res, "Authentication failed");
  }
};

/**
 * Restrict to specific roles
 * Usage: restrictTo("owner", "admin")
 */
const restrictTo = (...roles) => {
  return (req, res, next) => {
    // Tenant (owner) always passes role checks unless explicitly excluded
    if (req.userType === "tenant") return next();

    if (req.userType === "agent" && roles.includes(req.agent.role)) {
      return next();
    }

    return require("../utils/apiResponse").forbidden(
      res,
      "You do not have permission to perform this action"
    );
  };
};

/**
 * Ensures agent/tenant belongs to the same tenant context
 * Useful when agents try to access other tenant's data
 */
const requireTenantMatch = (req, res, next) => {
  const tenantId =
    req.userType === "tenant" ? req.tenant._id.toString() : req.agent.tenantId.toString();

  req.resolvedTenantId = tenantId;
  next();
};

module.exports = { protect, restrictTo, requireTenantMatch };
