const { validationResult } = require("express-validator");
const Tenant = require("../models/Tenant");
const Agent = require("../models/Agent");
const { success, badRequest, error } = require("../utils/apiResponse");
const federatedTokenStore = require("../utils/federatedTokenStore");

// ─── Issue Federated Token ─────────────────────────────────────────────────
// POST /api/v1/internal/federated-token — server-to-server only, protected
// by internalAuth (shared-secret header). Called by Texify's api backend
// during the "Open ChatFlow" handoff. Looks up a Tenant (owner) or Agent by
// email and, if found, issues a single-use 2-minute redeem code. Never logs
// the issued code.
const issueFederatedToken = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return badRequest(res, "Validation failed", errors.array());
    }

    const email = req.body.tenantEmail.trim().toLowerCase();

    const tenant = await Tenant.findOne({ email });
    if (tenant) {
      const code = federatedTokenStore.issue(tenant._id.toString(), "tenant");
      return success(res, { code }, "Federated token issued");
    }

    const agent = await Agent.findOne({ email });
    if (agent) {
      const code = federatedTokenStore.issue(agent._id.toString(), "agent");
      return success(res, { code }, "Federated token issued");
    }

    // Distinct "not_linked" error shape (not a generic 404) so the Texify
    // side can render "no ChatFlow account linked yet" instead of a raw error.
    return res.status(404).json({
      status: "error",
      code: "not_linked",
      message: "No ChatFlow account found for this email",
    });
  } catch (err) {
    console.error("Federated token error:", err.message);
    return error(res, "Failed to issue federated token");
  }
};

module.exports = { issueFederatedToken };
