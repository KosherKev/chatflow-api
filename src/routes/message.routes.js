const express = require("express");
const router = express.Router();
const { body } = require("express-validator");
const messageController = require("../controllers/message.controller");
const { protect } = require("../middleware/auth.middleware");
const { protectEither } = require("../middleware/visitor.middleware");

// POST /api/v1/messages
// Accepts both agent tokens AND visitor tokens (REST fallback for Socket.IO)
router.post(
  "/",
  protectEither,
  [
    body("conversationId").notEmpty().withMessage("conversationId is required"),
    body("content").trim().notEmpty().withMessage("content is required"),
    body("type").optional().isIn(["text", "image", "file"]).withMessage("Invalid message type"),
  ],
  messageController.sendMessage
);

// PUT /api/v1/messages/:messageId/read
// Agent-only: mark a specific message as read
router.put("/:messageId/read", protect, messageController.markRead);

module.exports = router;
