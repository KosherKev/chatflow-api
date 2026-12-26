const { validationResult } = require("express-validator");
const Tenant = require("../models/Tenant");
const Agent = require("../models/Agent");
const {
  generateAccessToken,
  generateRefreshToken,
  verifyRefreshToken,
  generateOnetimeToken,
  verifyOnetimeToken,
} = require("../utils/jwt");
const { success, created, error, badRequest, unauthorized, notFound } = require("../utils/apiResponse");
const emailService = require("../services/email.service");
const { tagUser } = require("../services/telemetry.service");
const { emailFilter } = require("../utils/email");
const mongoose = require("mongoose");

// Agent lookup that never guesses: the same address can be an agent of several tenants, so a
// tenant hint (`tenantId` in the body) is required once more than one non-owner agent matches.
// Returns { agent } | { ambiguous: true } | {} (none).
const findAgentForEmail = async (filter, tenantId, selectExtra = "") => {
  const q = { $and: [filter, { role: { $ne: "owner" } }] };
  if (tenantId) {
    if (!mongoose.isValidObjectId(tenantId)) return {};
    q.$and.push({ tenantId });
  }
  const agents = await Agent.find(q).select(selectExtra).limit(2);
  if (agents.length > 1) return { ambiguous: true };
  return agents.length ? { agent: agents[0] } : {};
};

const AMBIGUOUS_MSG =
  "This email is an agent on more than one workspace. Include the workspace id as tenantId to choose which one.";

// ─── Helper ──────────────────────────────────────────────────────────────────

const buildTokens = (id, tokenVersion, type) => {
  const payload = { id, tokenVersion, type };
  const accessToken = generateAccessToken(payload);
  const refreshToken = generateRefreshToken(payload);
  return { accessToken, refreshToken };
};

// ─── Register Tenant ─────────────────────────────────────────────────────────

const register = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return badRequest(res, "Validation failed", errors.array());
    }

    const { name, email, password } = req.body;

    // Check if tenant already exists
    const filter = emailFilter(email);
    if (!filter) return badRequest(res, "Valid email is required");
    const existing = await Tenant.findOne(filter);
    if (existing) {
      return badRequest(res, "An account with this email already exists");
    }

    // Create tenant
    const tenant = await Tenant.create({ name, email, password });

    // Auto-create the owner agent record for this tenant
    await Agent.create({
      tenantId: tenant._id,
      name: tenant.name,
      email: tenant.email,
      role: "owner",
      status: "active",
      // Owner agent shares tenant password — set directly on save
    });

    const { accessToken, refreshToken } = buildTokens(tenant._id, tenant.tokenVersion, "tenant");
    tagUser(res, tenant._id); // the signup request's own log line already carries the new id

    // Fire-and-forget welcome email
    emailService.sendTenantWelcome(tenant.email, tenant.name);

    return created(res, {
      tenant: tenant.toSafeObject(),
      accessToken,
      refreshToken,
    }, "Account created successfully");
  } catch (err) {
    console.error("Register error:", err);
    return error(res, "Registration failed");
  }
};

// ─── Login (Tenant or Agent) ──────────────────────────────────────────────────

const login = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return badRequest(res, "Validation failed", errors.array());
    }

    const { email, password, loginAs, tenantId: tenantHint } = req.body;
    const filter = emailFilter(email);
    if (!filter) return unauthorized(res, "Invalid email or password");
    const asAgent = loginAs === "agent";

    // First try to find a tenant (owner login), unless the caller asked for the agent account
    let tenant = asAgent ? null : await Tenant.findOne(filter).select("+password +tokenVersion");

    if (tenant) {
      if (!tenant.isActive) {
        return unauthorized(res, "Account has been deactivated");
      }
      const isMatch = await tenant.comparePassword(password);
      if (!isMatch) {
        // The owner account answers first. Do not leave an invited agent with this address
        // guessing why their password fails: say that an agent sign-in exists.
        const alsoAgent = await Agent.exists({ $and: [filter, { role: { $ne: "owner" }, status: "active", password: { $ne: null } }] });
        if (alsoAgent) {
          return unauthorized(res, "Invalid email or password. If you were invited as an agent, sign in as an agent (loginAs: \"agent\", plus tenantId if you belong to several workspaces).");
        }
        return unauthorized(res, "Invalid email or password");
      }

      const { accessToken, refreshToken } = buildTokens(tenant._id, tenant.tokenVersion, "tenant");
      tagUser(res, tenant._id);

      return success(res, {
        user: tenant.toSafeObject(),
        userType: "tenant",
        accessToken,
        refreshToken,
      }, "Login successful");
    }

    // Try agent login
    const found = await findAgentForEmail(filter, tenantHint, "+password +tokenVersion");
    if (found.ambiguous) return badRequest(res, AMBIGUOUS_MSG);
    const agent = found.agent;
    if (!agent) {
      return unauthorized(res, "Invalid email or password");
    }
    if (agent.status !== "active") {
      return unauthorized(res, "Agent account is not active");
    }
    if (!agent.password) {
      return unauthorized(res, "Please complete your account setup via the invite link");
    }
    const isMatch = await agent.comparePassword(password);
    if (!isMatch) {
      return unauthorized(res, "Invalid email or password");
    }

    const { accessToken, refreshToken } = buildTokens(agent._id, agent.tokenVersion, "agent");
    tagUser(res, agent._id);

    return success(res, {
      user: agent.toSafeObject(),
      userType: "agent",
      accessToken,
      refreshToken,
    }, "Login successful");
  } catch (err) {
    console.error("Login error:", err);
    return error(res, "Login failed");
  }
};

// ─── Refresh Access Token ─────────────────────────────────────────────────────

const refresh = async (req, res) => {
  try {
    const { refreshToken } = req.body;
    if (!refreshToken) {
      return badRequest(res, "Refresh token is required");
    }

    let decoded;
    try {
      decoded = verifyRefreshToken(refreshToken);
    } catch {
      return unauthorized(res, "Invalid or expired refresh token");
    }

    let user, tokenVersion;

    if (decoded.type === "tenant") {
      user = await Tenant.findById(decoded.id).select("+tokenVersion");
      if (!user) return unauthorized(res, "Account not found");
      if (!user.isActive) return unauthorized(res, "Account is deactivated");
      tokenVersion = user.tokenVersion;
    } else if (decoded.type === "agent") {
      user = await Agent.findById(decoded.id).select("+tokenVersion");
      if (!user) return unauthorized(res, "Agent not found");
      if (user.status !== "active") return unauthorized(res, "Agent account is not active");
      tokenVersion = user.tokenVersion;
    } else {
      return unauthorized(res, "Invalid token");
    }

    // Check tokenVersion matches — if not, this token was invalidated
    if (tokenVersion !== decoded.tokenVersion) {
      return unauthorized(res, "Session has been invalidated. Please login again");
    }

    tagUser(res, user._id);
    const newAccessToken = generateAccessToken({
      id: user._id,
      tokenVersion,
      type: decoded.type,
    });

    return success(res, { accessToken: newAccessToken }, "Token refreshed");
  } catch (err) {
    console.error("Refresh error:", err);
    return error(res, "Token refresh failed");
  }
};

// ─── Logout ───────────────────────────────────────────────────────────────────

const logout = async (req, res) => {
  try {
    // Increment tokenVersion to invalidate all existing tokens
    if (req.userType === "tenant") {
      await Tenant.findByIdAndUpdate(req.userId, { $inc: { tokenVersion: 1 } });
    } else {
      await Agent.findByIdAndUpdate(req.userId, { $inc: { tokenVersion: 1 } });
    }

    return success(res, {}, "Logged out successfully");
  } catch (err) {
    console.error("Logout error:", err);
    return error(res, "Logout failed");
  }
};

// ─── Forgot Password ──────────────────────────────────────────────────────────

const forgotPassword = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return badRequest(res, "Validation failed", errors.array());
    }

    const { email, loginAs, tenantId: tenantHint } = req.body;
    const filter = emailFilter(email);
    const generic = "If an account with that email exists, a reset link has been sent";
    if (!filter) return success(res, {}, generic);

    // Owner account first (as before) unless the caller asks for the agent account; an agent
    // address shared by several workspaces needs a tenant hint instead of a guess.
    let user = loginAs === "agent" ? null : await Tenant.findOne(filter);
    let userType = "tenant";

    if (!user) {
      const found = await findAgentForEmail(filter, tenantHint);
      if (found.ambiguous) return badRequest(res, AMBIGUOUS_MSG);
      user = found.agent || null;
      userType = "agent";
    }

    // Always return success to prevent email enumeration
    if (!user) {
      return success(res, {}, "If an account with that email exists, a reset link has been sent");
    }

    const resetToken = generateOnetimeToken({ id: user._id, type: userType }, "password_reset", "1h");
    const resetExpires = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

    if (userType === "tenant") {
      await Tenant.findByIdAndUpdate(user._id, {
        passwordResetToken: resetToken,
        passwordResetExpires: resetExpires,
      });
    } else {
      await Agent.findByIdAndUpdate(user._id, {
        passwordResetToken: resetToken,
        passwordResetExpires: resetExpires,
      });
    }

    // TODO (Phase 8): Send reset email via email service
    // await emailService.sendPasswordReset(user.email, resetToken);

    // Fire-and-forget — don't reveal whether email was sent (anti-enumeration)
    emailService.sendPasswordReset(user.email, user.name || user.email, resetToken);

    return success(res, {}, "If an account with that email exists, a reset link has been sent");
  } catch (err) {
    console.error("Forgot password error:", err);
    return error(res, "Password reset request failed");
  }
};

// ─── Reset Password ───────────────────────────────────────────────────────────

const resetPassword = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) {
      return badRequest(res, "Validation failed", errors.array());
    }

    const { token, password } = req.body;

    // Reset tokens are signed with the access secret (generateOnetimeToken). This
    // used to try the refresh secret first, which THROWS on a mismatch, so every
    // reset failed whenever the two secrets differed. The stored-token match
    // below is still what makes a token single-use.
    let decoded;
    try {
      decoded = verifyOnetimeToken(token, "password_reset", {
        legacy: (d) => d.type === "tenant" || d.type === "agent", // issued before `purpose` (≤1h old)
      });
    } catch {
      return badRequest(res, "Reset token is invalid or has expired");
    }

    let user;
    if (decoded.type === "tenant") {
      user = await Tenant.findOne({
        _id: decoded.id,
        passwordResetToken: token,
        passwordResetExpires: { $gt: new Date() },
      }).select("+passwordResetToken +passwordResetExpires");
    } else {
      user = await Agent.findOne({
        _id: decoded.id,
        passwordResetToken: token,
        passwordResetExpires: { $gt: new Date() },
      }).select("+passwordResetToken +passwordResetExpires");
    }

    if (!user) {
      return badRequest(res, "Reset token is invalid or has expired");
    }

    user.password = password;
    user.passwordResetToken = null;
    user.passwordResetExpires = null;
    user.tokenVersion += 1; // Invalidate all existing sessions
    await user.save();
    tagUser(res, user._id);

    return success(res, {}, "Password reset successfully. Please login with your new password");
  } catch (err) {
    console.error("Reset password error:", err);
    return error(res, "Password reset failed");
  }
};

module.exports = { register, login, refresh, logout, forgotPassword, resetPassword };
