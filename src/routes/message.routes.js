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
    body("clientId").optional({ nullable: true }).isString().isLength({ max: 64 }).withMessage("Invalid clientId"),
    body("replyToId").optional({ nullable: true }).isMongoId().withMessage("Invalid replyToId"),
    body("type").optional().isIn(["text", "image", "file"]).withMessage("Invalid message type"),
  ],
  messageController.sendMessage
);

// PUT /api/v1/messages/:messageId/read
// Agent-only: mark a specific message as read
router.put("/:messageId/read", protect, messageController.markRead);

// PUT /api/v1/messages/:messageId/reaction  { emoji }  — react (empty emoji clears yours)
router.put(
  "/:messageId/reaction",
  protect,
  [body("emoji").optional({ nullable: true }).isString().withMessage("emoji must be a string")],
  messageController.reactToMessage
);

// PUT /api/v1/messages/:messageId   { content }  — edit own message (15 min window)
router.put(
  "/:messageId",
  protect,
  [body("content").isString().trim().notEmpty().withMessage("content is required")],
  messageController.editMessage
);

// DELETE /api/v1/messages/:messageId — delete own message for everyone (soft)
router.delete("/:messageId", protect, messageController.deleteMessage);

module.exports = router;
