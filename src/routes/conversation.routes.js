const express = require("express");
const router = express.Router();
const { body, query } = require("express-validator");
const conversationController = require("../controllers/conversation.controller");
const { protect } = require("../middleware/auth.middleware");

// All conversation routes require agent/tenant auth
router.use(protect);

// GET /api/v1/conversations
// Query params: status, assignedTo (me|unassigned|<agentId>), propertyId, page, limit, search
router.get("/", conversationController.listConversations);

// GET /api/v1/conversations/:conversationId
router.get("/:conversationId", conversationController.getConversation);

// PUT /api/v1/conversations/:conversationId/assign
router.put(
  "/:conversationId/assign",
  [
    body("agentId").notEmpty().withMessage("agentId is required"),
    body("force").optional().isBoolean().withMessage("force must be a boolean"),
  ],
  conversationController.assignConversation
);

// PUT /api/v1/conversations/:conversationId/close
router.put("/:conversationId/close", conversationController.closeConversation);

// PUT /api/v1/conversations/:conversationId/reopen
router.put("/:conversationId/reopen", conversationController.reopenConversation);

// GET /api/v1/conversations/:conversationId/messages
// Query params: page, limit, since
router.get("/:conversationId/messages", conversationController.getMessages);

module.exports = router;
