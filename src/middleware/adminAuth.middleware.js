const crypto = require("crypto");

/**
 * Platform-operator auth (Kevin, not tenants/agents): a static token in
 * SUPER_ADMIN_TOKEN, compared in constant time. Fails CLOSED — if the env var
 * is unset the admin surface is disabled entirely (503), never open.
 * Accepts `x-admin-token: <token>`.
 */
const adminAuth = (req, res, next) => {
  const expected = process.env.SUPER_ADMIN_TOKEN;
  if (!expected || expected.length < 16) {
    return res.status(503).json({ status: "error", message: "Admin API is not configured" });
  }
  const provided = req.headers["x-admin-token"];
  if (typeof provided !== "string") {
    return res.status(401).json({ status: "error", message: "Admin token required" });
  }
  const a = crypto.createHash("sha256").update(provided).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  if (!crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ status: "error", message: "Invalid admin token" });
  }
  req.adminActor = "admin-token";
  next();
};

module.exports = { adminAuth };
