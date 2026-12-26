const express = require("express");
const router = express.Router();
const { body } = require("express-validator");
const { requireVerifiedEmail } = require("../services/emailVerification.service");
const { storedEmail } = require("../utils/email");
const cleanEmail = (v) => storedEmail(v) || v;
const agentController = require("../controllers/agent.controller");
const { protect, restrictTo } = require("../middleware/auth.middleware");
const { checkAgentLimit, requirePro } = require("../middleware/plan.middleware");
const { authLimiter } = require("../middleware/rateLimiter");

// ─── Public route (no auth needed) ───────────────────────────────────────────

// POST /api/v1/agents/accept-invite
// Called by invited agent to set their password and activate account
router.post(
  "/accept-invite",
  authLimiter,
  [
    body("token").notEmpty().withMessage("Invite token is required"),
    body("password")
      .isLength({ min: 8 })
      .withMessage("Password must be at least 8 characters"),
  ],
  agentController.acceptInvite
);

// ─── Protected routes ─────────────────────────────────────────────────────────

router.use(protect);

// GET /api/v1/agents/me — get own agent profile
router.get("/me", agentController.getMe);

// PATCH /api/v1/agents/me/fcm-token — register a device FCM token
router.patch(
  "/me/fcm-token",
  [
    body("token").notEmpty().withMessage("FCM token is required"),
    body("platform")
      .optional()
      .isIn(["android", "ios", "web"])
      .withMessage("Platform must be android, ios, or web"),
  ],
  agentController.registerFcmToken
);

// DELETE /api/v1/agents/me/fcm-token — unregister a device FCM token (on logout)
router.delete(
  "/me/fcm-token",
  [body("token").notEmpty().withMessage("FCM token is required")],
  agentController.unregisterFcmToken
);

// PATCH /api/v1/agents/me/avatar — upload/replace own profile picture
// (multipart, field "file"; multer runs inside the controller so it can
// return JSON errors — same pattern as POST /upload)
router.patch("/me/avatar", agentController.updateAvatar);

// DELETE /api/v1/agents/me/avatar — remove own profile picture
router.delete("/me/avatar", agentController.removeAvatar);

// GET /api/v1/agents/me/badge-count — total conversations awaiting a reply,
// for the client to set its OS app icon badge right after reading a chat.
router.get("/me/badge-count", agentController.getBadgeCount);

// GET /api/v1/agents
router.get("/", restrictTo("owner", "admin"), agentController.listAgents);

// POST /api/v1/agents/invite
router.post(
  "/invite",
  restrictTo("owner", "admin"),
  requireVerifiedEmail("invite teammates"),
  checkAgentLimit,
  [
    body("name").trim().notEmpty().withMessage("Agent name is required"),
    body("email").customSanitizer(cleanEmail).isEmail().withMessage("Valid email is required"),
    body("role")
      .optional()
      .isIn(["admin", "agent"])
      .withMessage("Role must be admin or agent"),
  ],
  agentController.inviteAgent
);

// GET /api/v1/agents/:agentId
router.get("/:agentId", restrictTo("owner", "admin"), agentController.getAgent);

// PUT /api/v1/agents/:agentId
router.put(
  "/:agentId",
  [
    body("name").optional().trim().notEmpty().withMessage("Name cannot be empty"),
    body("role")
      .optional()
      .isIn(["admin", "agent"])
      .withMessage("Role must be admin or agent"),
  ],
  agentController.updateAgent
);

// PUT /api/v1/agents/:agentId/properties — scope an agent to properties (Pro, audit F-22)
router.put(
  "/:agentId/properties",
  restrictTo("owner", "admin"),
  requirePro,
  agentController.setAgentProperties
);

// DELETE /api/v1/agents/:agentId
router.delete("/:agentId", restrictTo("owner", "admin"), agentController.removeAgent);

module.exports = router;
