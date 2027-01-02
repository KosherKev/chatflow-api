const { runUpload, ALLOWED_IMAGE_TYPES, MAX_IMAGE_SIZE } = require("../middleware/upload.middleware");
const { uploadToCloudinary, deleteFromCloudinary } = require("../services/cloudinary.service");
const Message = require("../models/Message");
const Conversation = require("../models/Conversation");
const Visitor = require("../models/Visitor");
const helply = require("../services/helply.service");
const { success, created, error, badRequest, notFound, forbidden } = require("../utils/apiResponse");
const { getIO } = require("../socket");
const { conversationRoom, tenantRoom } = require("../socket/rooms");

// helper
const resolveTenantId = (req) =>
  (req.tenant?._id || req.agent?.tenantId)?.toString();

// ─── Upload File Attachment ───────────────────────────────────────────────────
// POST /api/v1/upload
// Accepts: multipart/form-data with field "file" + body fields conversationId, (optional) content
// Requires: Pro plan  (enforced at route level)
// Accepts both agent tokens and visitor tokens

const uploadAttachment = async (req, res) => {
  try {
    // Run multer in-controller so we can return JSON errors instead of multer's default HTML
    await runUpload(req, res);
  } catch (multerErr) {
    return badRequest(res, multerErr.message);
  }

  if (!req.file) return badRequest(res, "No file uploaded. Use field name 'file'.");

  const { conversationId, content = "" } = req.body;
  if (!conversationId) return badRequest(res, "conversationId is required");

  try {
    let conversation, senderId, senderType, tenantId;

    // ── Determine sender ─────────────────────────────────────────────────────
    if (req.senderType === "visitor") {
      const visitor = await Visitor.findOne({
        visitorId: req.visitor.visitorId,
        propertyId: req.visitor.propertyId,
      });
      if (!visitor) return notFound(res, "Visitor not found");

      conversation = await Conversation.findOne({
        _id: conversationId,
        visitorId: visitor._id,
        status: { $in: ["pending", "open"] },
      });
      if (!conversation) return notFound(res, "Conversation not found or closed");

      senderId = visitor.visitorId;
      senderType = "visitor";
      tenantId = visitor.tenantId.toString();
    } else {
      tenantId = resolveTenantId(req);
      const agentId = req.agent?._id || null;

      conversation = await Conversation.findOne({
        _id: conversationId,
        tenantId,
        status: { $in: ["pending", "open"] },
      });
      if (!conversation) return notFound(res, "Conversation not found or closed");

      senderId = agentId ? agentId.toString() : "system";
      senderType = "agent";
    }

    // ── Image size guard ─────────────────────────────────────────────────────
    const isImage = ALLOWED_IMAGE_TYPES.includes(req.file.mimetype);
    if (isImage && req.file.size > MAX_IMAGE_SIZE) {
      return badRequest(res, "Image files must be under 5 MB");
    }

    // ── Upload to Cloudinary ─────────────────────────────────────────────────
    const cloudResult = await uploadToCloudinary(
      req.file.buffer,
      req.file.mimetype,
      tenantId,
      req.file.originalname
    );

    const attachment = {
      url:      cloudResult.secure_url,
      publicId: cloudResult.public_id,
      type:     isImage ? "image" : "file",
      name:     req.file.originalname,
      size:     req.file.size,
    };

    // ── Save message with attachment ─────────────────────────────────────────
    const message = await Message.create({
      conversationId,
      tenantId,
      senderId,
      senderType,
      type: isImage ? "image" : "file",
      content: content.trim(),
      attachments: [attachment],
    });

    // Update conversation unread counters
    if (senderType === "visitor") {
      await Conversation.findByIdAndUpdate(conversationId, {
        $inc: { unreadByAgent: 1 },
        updatedAt: new Date(),
      });
    } else {
      const updates = { $inc: { unreadByVisitor: 1 }, updatedAt: new Date() };
      updates.$set = { aiHandled: false, aiAnsweredAt: null }; // a human replied: they have the chat now
      if (conversation.status === "pending") {
        updates.$set.status = "open";
        if (req.agent?._id) updates.$set.assignedAgentId = req.agent._id;
      }
      const before = await Conversation.findByIdAndUpdate(conversationId, updates); // returns the old state
      if (helply.isTakeover(before)) helply.notifyEvent(conversationId, "agent_joined");
      // The file itself is not sent to Helply; its transcript needs some text.
      helply.notifyEvent(conversationId, "agent_message", message.content || (isImage ? "[Image attachment]" : "[File attachment]"));
    }

    // Broadcast via socket so widget and agent dashboards update in real-time
    try {
      const io = getIO();
      if (io) {
        const socketPayload = {
          message: {
            _id: message._id.toString(),
            conversationId: conversationId.toString(),
            tenantId: tenantId.toString(),
            senderId: senderId?.toString() || "system",
            senderType,
            type: isImage ? "image" : "file",
            content: message.content,
            attachments: [attachment],
            isRead: false,
            createdAt: message.createdAt,
            updatedAt: message.createdAt,
          },
          conversationId: conversationId.toString(),
        };
        // Single chained emit, not two separate .emit() calls — an agent socket
        // joined to both rooms (has this conversation open) would otherwise
        // receive the event twice. See AUDIT_2026-09-21.md F-01.
        io.to(conversationRoom(conversationId.toString()))
          .to(tenantRoom(tenantId.toString()))
          .emit("message:new", socketPayload);
      }
    } catch (e) {
      console.warn("uploadAttachment socket emit failed:", e.message);
    }

    return created(res, { message }, "File uploaded and message sent");
  } catch (err) {
    console.error("uploadAttachment error:", err);
    return error(res, err.message || "Upload failed");
  }
};

// ─── Delete Attachment ────────────────────────────────────────────────────────
// DELETE /api/v1/upload/:messageId
// Only the sender (agent who uploaded) or owner can delete
// Removes from Cloudinary AND soft-clears the attachment from the message

const deleteAttachment = async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const { messageId } = req.params;
    const agentId = req.agent?._id?.toString() || null;
    const isTenantOwner = !!req.tenant;

    const message = await Message.findOne({ _id: messageId, tenantId });
    if (!message) return notFound(res, "Message not found");

    if (!message.attachments || message.attachments.length === 0) {
      return badRequest(res, "Message has no attachments");
    }

    // Permission: only the sender agent or tenant owner can delete
    if (
      !isTenantOwner &&
      message.senderType === "agent" &&
      message.senderId.toString() !== agentId
    ) {
      return forbidden(res, "You can only delete your own attachments");
    }

    // Delete each attachment from Cloudinary
    for (const att of message.attachments) {
      if (att.publicId) {
        await deleteFromCloudinary(att.publicId, att.type === "image" ? "image/jpeg" : "application/pdf");
      }
    }

    // Clear attachments array and update message type back to text
    message.attachments = [];
    message.type = "text";
    if (!message.content) message.content = "[attachment deleted]";
    await message.save();

    return success(res, { message }, "Attachment deleted successfully");
  } catch (err) {
    console.error("deleteAttachment error:", err);
    return error(res);
  }
};

module.exports = { uploadAttachment, deleteAttachment };
