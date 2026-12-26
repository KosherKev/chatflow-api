const { validationResult } = require("express-validator");
const Agent = require("../models/Agent");
const Tenant = require("../models/Tenant");
const { generateOnetimeToken, verifyOnetimeToken } = require("../utils/jwt");
const {
  success,
  created,
  error,
  badRequest,
  notFound,
  forbidden,
} = require("../utils/apiResponse");
const emailService = require("../services/email.service");
const cloudinaryService = require("../services/cloudinary.service");
const notificationBadge = require("../services/notificationBadge.service");
const inlet = require("../services/inlet.service");
const { emailFilter } = require("../utils/email");
const { runAvatarUpload } = require("../middleware/avatarUpload.middleware");

// helper — resolve tenantId from req (owner tenant or agent)
const resolveTenantId = (req) =>
  (req.tenant?._id || req.agent?.tenantId).toString();

// ─── List Agents ──────────────────────────────────────────────────────────────

const listAgents = async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const agents = await Agent.find({ tenantId })
      .select("_id tenantId name email role avatar isOnline lastSeen status createdAt updatedAt")
      .sort({ createdAt: 1 })
      .lean();
    return success(res, { agents, count: agents.length });
  } catch (err) {
    console.error("listAgents error:", err);
    return error(res);
  }
};

// ─── Get Single Agent ─────────────────────────────────────────────────────────

const getAgent = async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const agent = await Agent.findOne({ _id: req.params.agentId, tenantId })
      .select("_id tenantId name email role avatar isOnline lastSeen status createdAt updatedAt")
      .lean();
    if (!agent) return notFound(res, "Agent not found");
    return success(res, { agent });
  } catch (err) {
    console.error("getAgent error:", err);
    return error(res);
  }
};

// ─── Invite Agent ─────────────────────────────────────────────────────────────

const inviteAgent = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return badRequest(res, "Validation failed", errors.array());

    const tenantId = resolveTenantId(req);
    const { name, email, role = "agent" } = req.body;

    // Prevent inviting with owner role
    if (role === "owner") {
      return badRequest(res, "Cannot assign owner role via invite");
    }

    // Check if agent already exists on this tenant
    const filter = emailFilter(email);
    if (!filter) return badRequest(res, "Valid email is required");
    const existing = await Agent.findOne({ $and: [filter, { tenantId }] });
    if (existing) {
      if (existing.status === "pending") {
        return badRequest(res, "An invite has already been sent to this email");
      }
      return badRequest(res, "An agent with this email already exists");
    }

    // Generate invite token (24h expiry)
    const inviteToken = generateOnetimeToken(
      { tenantId, email, type: "agent_invite" },
      "agent_invite",
      "24h"
    );
    const inviteExpires = new Date(Date.now() + 24 * 60 * 60 * 1000);

    const agent = await Agent.create({
      tenantId,
      name,
      email,
      role,
      status: "pending",
      inviteToken,
      inviteExpires,
    });

    // TODO (Phase 8): send invite email
    // await emailService.sendAgentInvite(email, name, inviteToken)

    // Resolve tenant name for the email
    const tenant = await Tenant.findById(tenantId).select("name");
    emailService.sendAgentInvite(email, name, tenant?.name || "Your Team", inviteToken);

    // NOTE: inviteToken is intentionally NOT included in the response body —
    // it is delivered exclusively via the invite email (see
    // emailService.sendAgentInvite above). Returning it here would widen the
    // token's exposure surface (e.g. into API/response-body logging or
    // monitoring tools) beyond the intended single email channel.
    // (Production audit finding #33.)
    return created(
      res,
      { agent: agent.toSafeObject() },
      "Invite sent successfully"
    );
  } catch (err) {
    console.error("inviteAgent error:", err);
    return error(res);
  }
};

// ─── Accept Invite ────────────────────────────────────────────────────────────

const acceptInvite = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return badRequest(res, "Validation failed", errors.array());

    const { token, password } = req.body;

    // Verify the token
    let decoded;
    try {
      decoded = verifyOnetimeToken(token, "agent_invite", {
        legacy: (d) => d.type === "agent_invite", // issued before `purpose` (≤24h old)
      });
    } catch {
      return badRequest(res, "Invite link is invalid or has expired");
    }

    if (decoded.type !== "agent_invite") {
      return badRequest(res, "Invalid invite token");
    }

    // Find the pending agent
    const inviteFilter = emailFilter(decoded.email);
    if (!inviteFilter) return badRequest(res, "Invite link is invalid or has expired");
    const agent = await Agent.findOne({
      $and: [inviteFilter, { tenantId: decoded.tenantId }],
      status: "pending",
      inviteExpires: { $gt: new Date() },
    }).select("+inviteToken +inviteExpires");

    if (!agent) {
      return badRequest(res, "Invite link is invalid or has expired");
    }

    // Activate agent and set password
    agent.password = password;
    agent.status = "active";
    agent.emailVerified = true; // they used the link mailed to this address
    agent.emailVerifiedAt = new Date();
    agent.inviteToken = null;
    agent.inviteExpires = null;
    await agent.save();
    require("../services/telemetry.service").tagUser(res, agent._id);

    return success(res, { agent: agent.toSafeObject() }, "Account activated successfully. You can now log in.");
  } catch (err) {
    console.error("acceptInvite error:", err);
    return error(res);
  }
};

// ─── Update Agent ─────────────────────────────────────────────────────────────

const updateAgent = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return badRequest(res, "Validation failed", errors.array());

    const tenantId = resolveTenantId(req);
    const { agentId } = req.params;
    const { name, role } = req.body;

    const agent = await Agent.findOne({ _id: agentId, tenantId });
    if (!agent) return notFound(res, "Agent not found");

    // Prevent changing the owner's role
    if (agent.role === "owner") {
      return forbidden(res, "Cannot modify the owner agent");
    }

    // Only owner/admin can change roles; agents can only edit themselves
    const requestorRole = req.tenant ? "owner" : req.agent?.role;
    const isSelf = req.userId?.toString() === agentId;

    if (role && !["owner", "admin"].includes(requestorRole)) {
      return forbidden(res, "Only owners and admins can change agent roles");
    }

    if (!isSelf && !["owner", "admin"].includes(requestorRole)) {
      return forbidden(res, "You can only update your own profile");
    }

    const previousRole = agent.role;
    if (name) agent.name = name;
    if (role && role !== "owner") agent.role = role;

    await agent.save();
    if (agent.role !== previousRole) {
      inlet.audit({
        type: "permission_change", actorLabel: inlet.actorFromRequest(req), action: "agent.role_changed",
        targetType: "agent", targetId: agent._id, before: { role: previousRole, email: agent.email }, after: { role: agent.role, tenantId: String(tenantId) },
      });
    }
    return success(res, { agent: agent.toSafeObject() }, "Agent updated successfully");
  } catch (err) {
    console.error("updateAgent error:", err);
    return error(res);
  }
};

// ─── Set Agent Property Scope (audit F-22, Pro) ───────────────────────────────
// PUT /agents/:agentId/properties  { propertyIds: [id, ...] }  ([] = all properties)

const setAgentProperties = async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const { agentId } = req.params;
    const { propertyIds } = req.body;

    if (!Array.isArray(propertyIds)) return badRequest(res, "propertyIds must be an array");

    const agent = await Agent.findOne({ _id: agentId, tenantId });
    if (!agent) return notFound(res, "Agent not found");
    if (agent.role === "owner") return forbidden(res, "Cannot scope the owner agent");

    const unique = [...new Set(propertyIds.map(String))];
    const Property = require("../models/Property");
    const valid = await Property.countDocuments({ _id: { $in: unique }, tenantId, isActive: true });
    if (valid !== unique.length) {
      return badRequest(res, "One or more properties were not found on your account");
    }

    agent.propertyIds = unique;
    await agent.save();
    return success(res, { agent: agent.toSafeObject() }, "Agent property scope updated");
  } catch (err) {
    console.error("setAgentProperties error:", err);
    return error(res);
  }
};

// ─── Remove Agent ─────────────────────────────────────────────────────────────

const removeAgent = async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const { agentId } = req.params;

    const agent = await Agent.findOne({ _id: agentId, tenantId });
    if (!agent) return notFound(res, "Agent not found");

    // Cannot remove the owner
    if (agent.role === "owner") {
      return forbidden(res, "Cannot remove the owner agent");
    }

    // Cannot remove yourself
    if (req.userId?.toString() === agentId) {
      return forbidden(res, "You cannot remove yourself");
    }

    await Agent.findByIdAndDelete(agentId);
    inlet.audit({
      type: "permission_change", actorLabel: inlet.actorFromRequest(req), action: "agent.removed",
      targetType: "agent", targetId: agent._id, before: { role: agent.role, email: agent.email, tenantId: String(tenantId) },
    });
    return success(res, {}, "Agent removed successfully");
  } catch (err) {
    console.error("removeAgent error:", err);
    return error(res);
  }
};

// ─── Get Own Agent Profile (me) ───────────────────────────────────────────────

const getMe = async (req, res) => {
  try {
    // Works for both tenant (owner agent) and agent tokens
    let agent;

    if (req.userType === "tenant") {
      // Fetch the owner agent record for this tenant
      agent = await Agent.findOne({ tenantId: req.tenant._id, role: "owner" });
    } else {
      agent = await Agent.findById(req.userId);
    }

    if (!agent) return notFound(res, "Agent profile not found");
    return success(res, { agent: agent.toSafeObject() });
  } catch (err) {
    console.error("getMe error:", err);
    return error(res);
  }
};

// ─── Register FCM Token ───────────────────────────────────────────────────────
// PATCH /api/v1/agents/me/fcm-token
// Called by the mobile app after login (or when FCM token refreshes).
// Stores the device token so the server can send push notifications.
// One agent may have multiple devices — we keep one token per unique token string.

const registerFcmToken = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return badRequest(res, "Validation failed", errors.array());

    const { token, platform = "android" } = req.body;

    // Resolve the agent record (works for both tenant and agent tokens)
    let agent;
    if (req.userType === "tenant") {
      agent = await Agent.findOne({ tenantId: req.tenant._id, role: "owner" })
        .select("+fcmTokens");
    } else {
      agent = await Agent.findById(req.userId).select("+fcmTokens");
    }

    if (!agent) return notFound(res, "Agent not found");

    // Remove any existing entry with this exact token (upsert-style)
    agent.fcmTokens = agent.fcmTokens.filter((t) => t.token !== token);

    // Cap at 5 devices per agent — drop the oldest if at limit
    if (agent.fcmTokens.length >= 5) {
      agent.fcmTokens.sort((a, b) => a.updatedAt - b.updatedAt);
      agent.fcmTokens.shift();
    }

    agent.fcmTokens.push({ token, platform, updatedAt: new Date() });
    await agent.save();

    console.log(`[FCM] Token registered for agent ${agent._id} (${platform})`);
    return success(res, {}, "FCM token registered");
  } catch (err) {
    console.error("registerFcmToken error:", err);
    return error(res);
  }
};

// ─── Unregister FCM Token ─────────────────────────────────────────────────────
// DELETE /api/v1/agents/me/fcm-token
// Called by the mobile app on logout to stop receiving push notifications
// on this device after the session ends.

const unregisterFcmToken = async (req, res) => {
  try {
    const errors = validationResult(req);
    if (!errors.isEmpty()) return badRequest(res, "Validation failed", errors.array());

    const { token } = req.body;

    let agent;
    if (req.userType === "tenant") {
      agent = await Agent.findOne({ tenantId: req.tenant._id, role: "owner" })
        .select("+fcmTokens");
    } else {
      agent = await Agent.findById(req.userId).select("+fcmTokens");
    }

    if (!agent) return notFound(res, "Agent not found");

    const before = agent.fcmTokens.length;
    agent.fcmTokens = agent.fcmTokens.filter((t) => t.token !== token);

    if (agent.fcmTokens.length !== before) {
      await agent.save();
      console.log(`[FCM] Token unregistered for agent ${agent._id}`);
    }

    return success(res, {}, "FCM token removed");
  } catch (err) {
    console.error("unregisterFcmToken error:", err);
    return error(res);
  }
};

// ─── Avatar ─────────────────────────────────────────────────────────────────
// PATCH /api/v1/agents/me/avatar — upload/replace the caller's own profile
// picture. Works for both a tenant owner (writes Tenant.avatar, which is what
// GET /tenant returns) and an agent (writes Agent.avatar, returned by
// GET /agents/me) — each identity's picture lives on the document its own
// profile read comes from, not on a third record.

// Resolves the Mongoose document that owns the caller's own avatar field.
const resolveOwnProfileDoc = async (req) => {
  if (req.userType === "tenant") {
    return { doc: await Tenant.findById(req.tenant._id).select("+avatarPublicId"), label: "Tenant" };
  }
  return { doc: await Agent.findById(req.userId).select("+avatarPublicId"), label: "Agent" };
};

const updateAvatar = async (req, res) => {
  try {
    await runAvatarUpload(req, res);
  } catch (multerErr) {
    const tooBig = multerErr.code === "LIMIT_FILE_SIZE";
    return res.status(tooBig ? 413 : 400).json({
      status: "error",
      code: tooBig ? "TOO_LARGE" : multerErr.code || "UPLOAD_ERROR",
      message: tooBig ? "That image is too large (limit 5 MB)." : multerErr.message,
    });
  }
  if (!req.file) return badRequest(res, "No image uploaded. Use field name 'file'.");

  try {
    const tenantId = resolveTenantId(req);
    const { doc, label } = await resolveOwnProfileDoc(req);
    if (!doc) return notFound(res, `${label} not found`);

    const cloudResult = await cloudinaryService.uploadToCloudinary(
      req.file.buffer,
      req.file.mimetype,
      tenantId,
      req.file.originalname
    );

    const oldPublicId = doc.avatarPublicId;
    doc.avatar = cloudResult.secure_url;
    doc.avatarPublicId = cloudResult.public_id;
    await doc.save();

    // Best-effort cleanup of the replaced image — never blocks the response.
    if (oldPublicId) {
      cloudinaryService.deleteFromCloudinary(oldPublicId, "image/jpeg").catch((e) => {
        console.warn("updateAvatar: old avatar cleanup failed:", e.message);
      });
    }

    console.log(`[Avatar] Updated for ${label.toLowerCase()} ${doc._id}`);
    return success(res, { avatar: doc.avatar }, "Avatar updated");
  } catch (err) {
    console.error("updateAvatar error:", err);
    return error(res);
  }
};

// DELETE /api/v1/agents/me/avatar — remove the caller's own profile picture.
const removeAvatar = async (req, res) => {
  try {
    const { doc, label } = await resolveOwnProfileDoc(req);
    if (!doc) return notFound(res, `${label} not found`);

    const oldPublicId = doc.avatarPublicId;
    doc.avatar = null;
    doc.avatarPublicId = null;
    await doc.save();

    if (oldPublicId) {
      cloudinaryService.deleteFromCloudinary(oldPublicId, "image/jpeg").catch((e) => {
        console.warn("removeAvatar: cleanup failed:", e.message);
      });
    }

    return success(res, {}, "Avatar removed");
  } catch (err) {
    console.error("removeAvatar error:", err);
    return error(res);
  }
};

// ─── Badge Count ───────────────────────────────────────────────────────────────
// GET /api/v1/agents/me/badge-count
// The client calls this right after opening a conversation (which marks it
// read server-side) to update the OS app icon badge immediately, without
// waiting for the next push to carry a fresh count.
const getBadgeCount = async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const count = await notificationBadge.getBadgeCount(tenantId);
    return success(res, { count });
  } catch (err) {
    console.error("getBadgeCount error:", err);
    return error(res);
  }
};

// ─── Module exports ───────────────────────────────────────────────────────────

module.exports = {
  setAgentProperties,
  listAgents,
  getAgent,
  inviteAgent,
  acceptInvite,
  updateAgent,
  removeAgent,
  getMe,
  registerFcmToken,
  unregisterFcmToken,
  updateAvatar,
  removeAvatar,
  getBadgeCount,
};
