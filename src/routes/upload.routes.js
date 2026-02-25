const express = require("express");
const router = express.Router();
const uploadController = require("../controllers/upload.controller");
const { protectEither } = require("../middleware/visitor.middleware");
const { protect } = require("../middleware/auth.middleware");
const { requirePro } = require("../middleware/plan.middleware");

// POST /api/v1/upload
// Pro plan only — upload a file/image attachment and create a message
// Accepts agent tokens OR visitor tokens (multipart/form-data, field: "file")
// Body also needs: conversationId, optional content
router.post(
  "/",
  protectEither,   // sets req.senderType ("visitor" | "agent")
  requirePro,      // pro plan check — must come after auth so req.tenant is set
  uploadController.uploadAttachment
);

// DELETE /api/v1/upload/:messageId
// Agent / tenant owner only — delete an attachment from Cloudinary + clear message
router.delete(
  "/:messageId",
  protect,
  uploadController.deleteAttachment
);

module.exports = router;
