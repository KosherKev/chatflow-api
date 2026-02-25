const express = require("express");
const router  = express.Router();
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

module.exports = router;
