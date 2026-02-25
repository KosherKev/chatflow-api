const Message = require("../models/Message");
const Conversation = require("../models/Conversation");
const Visitor = require("../models/Visitor");
const { success, error, badRequest, notFound, forbidden } = require("../utils/apiResponse");

// helper
const resolveTenantId = (req) =>
  (req.tenant?._id || req.agent?.tenantId).toString();

// ─── Send Message (REST fallback) ─────────────────────────────────────────────
// Used when Socket.IO is unavailable (e.g. mobile app offline send, server-side bots)
// Supports both agent-side (Bearer agent/tenant token) and visitor-side (Bearer visitorToken)

const sendMessage = async (req, res) => {
  try {
    const { conversationId, content, type = "text" } = req.body;

    if (!conversationId) return badRequest(res, "conversationId is required");
    if (!content?.trim()) return badRequest(res, "content is required");

    let conversation, senderId, senderType, tenantId;

    if (req.senderType === "visitor") {
      // Visitor sending via REST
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
      tenantId = visitor.tenantId;

      await Conversation.findByIdAndUpdate(conversationId, {
        $inc: { unreadByAgent: 1 },
        updatedAt: new Date(),
      });
    } else {
      // Agent / tenant sending via REST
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

      // First agent reply — open the conversation and assign
      const updates = { $inc: { unreadByVisitor: 1 }, updatedAt: new Date() };
      if (conversation.status === "pending") {
        updates.$set = { status: "open" };
        if (agentId) updates.$set.assignedAgentId = agentId;
      }
      await Conversation.findByIdAndUpdate(conversationId, updates);
    }

    const message = await Message.create({
      conversationId,
      tenantId,
      senderId,
      senderType,
      type,
      content: content.trim(),
    });

    return success(res, { message }, "Message sent", 201);
  } catch (err) {
    console.error("sendMessage error:", err);
    return error(res);
  }
};

// ─── Mark Message as Read ─────────────────────────────────────────────────────

const markRead = async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const { messageId } = req.params;

    const message = await Message.findOne({ _id: messageId, tenantId });
    if (!message) return notFound(res, "Message not found");

    if (message.isRead) {
      return success(res, { message }, "Message already marked as read");
    }

    message.isRead = true;
    message.readAt = new Date();
    await message.save();

    return success(res, { message }, "Message marked as read");
  } catch (err) {
    console.error("markRead error:", err);
    return error(res);
  }
};

module.exports = { sendMessage, markRead };
