const crypto = require("crypto");

/**
 * Auth for scheduler-triggered internal endpoints (cron-job.org calls these).
 * Shared secret in CRON_SECRET, sent as `x-cron-secret`, compared in constant
 * time. Fails CLOSED: with no/short secret configured the endpoints return 503.
 */
const cronAuth = (req, res, next) => {
  const expected = process.env.CRON_SECRET;
  if (!expected || expected.length < 16) {
    return res.status(503).json({ status: "error", message: "Scheduler endpoints are not configured" });
  }
  const provided = req.headers["x-cron-secret"];
  if (typeof provided !== "string") {
    return res.status(401).json({ status: "error", message: "Scheduler secret required" });
  }
  const a = crypto.createHash("sha256").update(provided).digest();
  const b = crypto.createHash("sha256").update(expected).digest();
  if (!crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ status: "error", message: "Invalid scheduler secret" });
  }
  next();
};

module.exports = { cronAuth };
