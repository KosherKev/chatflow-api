const jwt = require("jsonwebtoken");
const { unauthorized } = require("../utils/apiResponse");

/**
 * Generate a short-lived visitor token
 * Stores visitorId + propertyId so the visitor can access their own conversation
 */
const generateVisitorToken = (visitorId, propertyId) => {
  return jwt.sign(
    { visitorId, propertyId, type: "visitor" },
    process.env.JWT_ACCESS_SECRET,
    { expiresIn: "30d" } // visitors get a longer session
  );
};

/**
 * Middleware: verify visitor token
 * Attaches req.visitor = { visitorId, propertyId }
 */
const protectVisitor = (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return unauthorized(res, "No visitor token provided");
    }

    const token = authHeader.split(" ")[1];
    const decoded = jwt.verify(token, process.env.JWT_ACCESS_SECRET);

    if (decoded.type !== "visitor") {
      return unauthorized(res, "Invalid token type");
    }

    req.visitor = {
      visitorId:  decoded.visitorId,
      propertyId: decoded.propertyId,
    };
    next();
  } catch (err) {
    if (err.name === "TokenExpiredError") return unauthorized(res, "Visitor token expired");
    return unauthorized(res, "Invalid visitor token");
  }
};

/**
 * Middleware: accepts EITHER a valid agent/tenant Bearer token OR a visitor token
 * Used on routes that both sides can call (e.g. GET messages, POST message)
 * Sets req.senderType = "visitor" | "agent" | "tenant"
 */
const protectEither = async (req, res, next) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return unauthorized(res, "Authentication required");
    }

    const token = authHeader.split(" ")[1];
    const decoded = jwt.verify(token, process.env.JWT_ACCESS_SECRET);

    if (decoded.type === "visitor") {
      req.visitor = { visitorId: decoded.visitorId, propertyId: decoded.propertyId };
      req.senderType = "visitor";
      return next();
    }

    // Fall through to the normal protect middleware logic
    const { protect } = require("./auth.middleware");
    return protect(req, res, next);
  } catch (err) {
    if (err.name === "TokenExpiredError") return unauthorized(res, "Token expired");
    return unauthorized(res, "Invalid token");
  }
};

module.exports = { generateVisitorToken, protectVisitor, protectEither };
