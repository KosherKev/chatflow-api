const express = require("express");
const router  = express.Router();
const { body } = require("express-validator");
const widgetController = require("../controllers/widget.controller");
const { protectVisitor } = require("../middleware/visitor.middleware");

// ─── All public (no auth) ─────────────────────────────────────────────────────

// GET /api/v1/widget/init/:widgetId
// Called by snippet on every page load — returns widget config + online status
router.get("/init/:widgetId", widgetController.initWidget);

// POST /api/v1/widget/visitor
// Called by snippet after init — creates or resumes a visitor session
// Returns a visitorToken for subsequent authenticated widget calls
router.post("/visitor", widgetController.registerVisitor);

// ─── Visitor-authenticated routes ─────────────────────────────────────────────

// POST /api/v1/widget/visitor/identify
// The host page passes a token its own backend signed for this visitor
// (ChatFlow.identify(token)). Stored opaquely and relayed to Helply, which
// verifies it; ChatFlow never trusts it. Empty string clears it.
router.post(
  "/visitor/identify",
  protectVisitor,
  [body("identityToken").isString().isLength({ max: 4096 }).withMessage("identityToken must be a string up to 4096 characters")],
  widgetController.identifyVisitor
);

// GET /api/v1/widget/conversations
// Returns the visitor's conversation history
router.get(
  "/conversations",
  protectVisitor,
  widgetController.getVisitorConversations
);

// GET /api/v1/widget/conversations/:conversationId/messages
// Returns paginated messages for a specific conversation
// Supports ?page=1&limit=30&since=<isoDate> for reconnect catch-up
router.get(
  "/conversations/:conversationId/messages",
  protectVisitor,
  widgetController.getConversationMessages
);

// POST /api/v1/widget/report
// Visitor-initiated issue report (audit F-15) — free-text, optionally scoped
// to a conversation. v1: reaches the tenant via email only, no dedicated
// resolution workflow yet (see AUDIT_2026-09-21.md F-15 for the smallest-
// version rationale).
router.post(
  "/report",
  protectVisitor,
  [
    body("message")
      .trim()
      .notEmpty().withMessage("Please describe the issue")
      .isLength({ max: 2000 }).withMessage("Message is too long (max 2000 characters)"),
    body("conversationId").optional().isMongoId(),
  ],
  widgetController.reportIssue
);

module.exports = router;
