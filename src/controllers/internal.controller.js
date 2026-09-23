const { validationResult } = require("express-validator");
const Tenant = require("../models/Tenant");
const Agent = require("../models/Agent");
const { success, badRequest, error } = require("../utils/apiResponse");
const federatedTokenStore = require("../utils/federatedTokenStore");
const crypto = require("crypto");
const emailService = require("../services/email.service");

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

// ─── Provision Tenant ──────────────────────────────────────────────────────
// POST /api/v1/internal/provision-tenant — server-to-server only. Creates a
// ChatFlow owner account for a Texify user who has none yet. The account has
// NO usable password (a random one nobody sees): the owner signs in through
// the Texify SSO handoff, and can set a real password later through the normal
// forgot-password flow if they want to use the mobile app. Idempotent: an
// existing account is reported as created:false and never modified.
const provisionTenant = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return badRequest(res, "Validation failed", errors.array());
    }

    const email = req.body.email.trim().toLowerCase();
    const name = req.body.name.trim();

    const existing = (await Tenant.findOne({ email })) || (await Agent.findOne({ email }));
    if (existing) {
      return success(res, { created: false }, "ChatFlow account already exists");
    }

    let tenant;
    try {
      tenant = await Tenant.create({
        name,
        email,
        password: crypto.randomBytes(32).toString("hex"),
      });
    } catch (err) {
      // Lost a race with a concurrent provision/register for the same email.
      if (err && err.code === 11000) {
        return success(res, { created: false }, "ChatFlow account already exists");
      }
      throw err;
    }

    await Agent.create({
      tenantId: tenant._id,
      name: tenant.name,
      email: tenant.email,
      role: "owner",
      status: "active",
    });

    emailService.sendTenantWelcome(tenant.email, tenant.name);

    return success(res, { created: true }, "ChatFlow account created");
  } catch (err) {
    console.error("Provision tenant error:", err.message);
    return error(res, "Failed to provision ChatFlow account");
  }
};

module.exports = { issueFederatedToken, provisionTenant };
