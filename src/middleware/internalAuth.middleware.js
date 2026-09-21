const { unauthorized, error } = require("../utils/apiResponse");

/**
 * Verifies trusted server-to-server requests via a shared-secret header.
 * Mirrors Texify's X-Job-Secret / jobAuth.js pattern (see Texify/api's
 * src/middleware/jobAuth.js) for cross-system internal-auth consistency.
 *
 * Used by the federated-login internal endpoint (POST
 * /api/v1/internal/federated-token) that Texify's api backend calls
 * server-to-server to issue a redeem-once SSO code. Never log the secret
 * itself, even on mismatch.
 */
const internalAuth = (req, res, next) => {
  const secret = req.header("X-Internal-Secret");

  if (!process.env.INTERNAL_API_SECRET) {
    return error(res, "INTERNAL_API_SECRET not configured", 500);
  }

  if (!secret || secret !== process.env.INTERNAL_API_SECRET) {
    return unauthorized(res, "Unauthorized internal request");
  }

  next();
};

module.exports = internalAuth;
