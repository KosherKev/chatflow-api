const { validationResult } = require("express-validator");
const Tenant = require("../models/Tenant");
const Agent = require("../models/Agent");
const { success, badRequest, error, notFound } = require("../utils/apiResponse");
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
// ChatFlow owner account for a Texify user who has none yet. If `password` is
// supplied (the plaintext the user just typed into Texify — never stored by
// Texify itself, forwarded once over this authenticated channel) it becomes
// the account's real, usable password, so the owner can log into ChatFlow's
// own site/app with it immediately. Without one, a random unusable password
// is set instead (the pre-password-support behavior). Idempotent: an
// existing account is reported as created:false and never modified.
const provisionTenant = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return badRequest(res, "Validation failed", errors.array());
    }

    const email = req.body.email.trim().toLowerCase();
    const name = req.body.name.trim();
    const password = req.body.password || crypto.randomBytes(32).toString("hex");

    const existing = (await Tenant.findOne({ email })) || (await Agent.findOne({ email }));
    if (existing) {
      return success(res, { created: false }, "ChatFlow account already exists");
    }

    let tenant;
    try {
      tenant = await Tenant.create({ name, email, password });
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

// ─── Verify Credentials ─────────────────────────────────────────────────────
// POST /api/v1/internal/verify-credentials — server-to-server only, and
// ADDITIONALLY rate-limited (see internal.routes.js) since a shared-secret
// leak would otherwise turn this into an unthrottled password-guessing
// oracle. Checks an email/password pair the SAME way POST /auth/login does
// (tenant first, then agent) and reports only whether it matched, plus who
// it is — never a token, never the password back. Used by Texify's "sign in
// with ChatFlow" flow: Texify never stores this password, only forwards it
// here once per attempt.
const verifyCredentials = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return badRequest(res, "Validation failed", errors.array());
    }

    const email = req.body.email.trim().toLowerCase();
    const { password } = req.body;

    const tenant = await Tenant.findOne({ email }).select("+password");
    if (tenant) {
      if (!tenant.isActive || !(await tenant.comparePassword(password))) {
        return res.status(401).json({ status: "error", message: "Invalid ChatFlow email or password" });
      }
      return success(res, { valid: true, role: "owner", name: tenant.name, ownerEmail: tenant.email });
    }

    const agent = await Agent.findOne({ email }).select("+password");
    if (agent) {
      if (agent.status !== "active" || !(await agent.comparePassword(password))) {
        return res.status(401).json({ status: "error", message: "Invalid ChatFlow email or password" });
      }
      const owner = await Tenant.findById(agent.tenantId).select("email");
      if (!owner) {
        return res.status(401).json({ status: "error", message: "Invalid ChatFlow email or password" });
      }
      return success(res, { valid: true, role: agent.role, name: agent.name, ownerEmail: owner.email });
    }

    return res.status(401).json({ status: "error", message: "Invalid ChatFlow email or password" });
  } catch (err) {
    console.error("Verify credentials error:", err.message);
    return error(res, "Failed to verify credentials");
  }
};

// ─── Agents For Tenant ──────────────────────────────────────────────────────
// POST /api/v1/internal/agents-for-tenant — server-to-server only. Given a
// tenant OWNER's email, returns the tenant's name plus its full agent roster
// (name/email/role/status, owner included) so Texify can mirror ChatFlow's
// org structure into its own Organization/User model. Deliberately does NOT
// accept an agent's email — the roster is only ever pulled by/for the owner
// identity, matching how `ownerEmail` is resolved in verifyCredentials above.
const agentsForTenant = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return badRequest(res, "Validation failed", errors.array());
    }

    const email = req.body.email.trim().toLowerCase();
    const tenant = await Tenant.findOne({ email });
    if (!tenant) return notFound(res, "No ChatFlow tenant found for this email");

    const agents = await Agent.find({ tenantId: tenant._id }).select("name email role status");

    return success(res, {
      tenant: { name: tenant.name, email: tenant.email },
      agents: agents.map((a) => ({ name: a.name, email: a.email, role: a.role, status: a.status })),
    });
  } catch (err) {
    console.error("Agents-for-tenant error:", err.message);
    return error(res, "Failed to load agent roster");
  }
};

// ─── Texify Link Established ────────────────────────────────────────────────
// POST /api/v1/internal/texify-link-established — server-to-server only.
// Texify calls this once it has successfully created/confirmed a federated
// link for a ChatFlow identity (owner OR agent email). Resolves to the
// owning tenant either way and sets `texifyLinked = true`, which is the only
// thing that gates whether future agent add/remove/role-change events push a
// roster update to Texify (texifySync.service.js). Idempotent, always 200 —
// this is a best-effort signal, not something Texify's flow should fail on.
const texifyLinkEstablished = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return badRequest(res, "Validation failed", errors.array());
    }

    const email = req.body.email.trim().toLowerCase();
    const tenant = await Tenant.findOne({ email });
    if (tenant) {
      if (!tenant.texifyLinked) {
        tenant.texifyLinked = true;
        await tenant.save();
      }
      return success(res, {}, "Link recorded");
    }

    const agent = await Agent.findOne({ email });
    if (agent) {
      await Tenant.updateOne({ _id: agent.tenantId, texifyLinked: false }, { $set: { texifyLinked: true } });
    }
    return success(res, {}, "Link recorded");
  } catch (err) {
    console.error("Texify-link-established error:", err.message);
    return error(res, "Failed to record link");
  }
};

module.exports = { issueFederatedToken, provisionTenant, verifyCredentials, agentsForTenant, texifyLinkEstablished };
