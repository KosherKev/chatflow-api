const Message = require("../models/Message");
const Conversation = require("../models/Conversation");
const Visitor = require("../models/Visitor");
const Agent = require("../models/Agent");
const flood = require("../services/floodControl.service");
const helply = require("../services/helply.service");
const { success, error, badRequest, notFound, forbidden } = require("../utils/apiResponse");
const { getIO } = require("../socket");
const { checkAgentAssignable } = require("../services/agentScope.service");
const { conversationRoom, tenantRoom } = require("../socket/rooms");

// helper
const resolveTenantId = (req) =>
  (req.tenant?._id || req.agent?.tenantId).toString();

const findDuplicate = (conversationId, senderId, clientId) =>
  clientId ? Message.findOne({ conversationId, senderId, clientId }) : null;

// ─── Send Message (REST fallback) ─────────────────────────────────────────────
// Used when Socket.IO is unavailable (e.g. mobile app offline send, server-side bots)
// Supports both agent-side (Bearer agent/tenant token) and visitor-side (Bearer visitorToken)

const sendMessage = async (req, res) => {
  try {
    const { conversationId, content, type = "text" } = req.body;
    const clientId = typeof req.body.clientId === "string" && req.body.clientId ? req.body.clientId.slice(0, 64) : null;
    const replyToId = req.body.replyToId || null;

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

      // Same per-visitor limit as the socket path, so REST can't be used to bypass it.
      const limit = flood.visitorMessage(visitor.visitorId);
      if (!limit.ok) {
        res.set("Retry-After", String(Math.max(1, Math.ceil(limit.retryAfterMs / 1000))));
        return res.status(429).json({ status: "error", code: "RATE_LIMITED", message: "You're sending messages too quickly. Please wait a moment.", retryAfterMs: limit.retryAfterMs });
      }

      conversation = await Conversation.findOne({
        _id: conversationId,
        visitorId: visitor._id,
        status: { $in: ["pending", "open"] },
      });
      if (!conversation) return notFound(res, "Conversation not found or closed");

      senderId = visitor.visitorId;
      senderType = "visitor";
      tenantId = visitor.tenantId;

      const dup = await findDuplicate(conversationId, senderId, clientId);
      if (dup) return success(res, { message: dup }, "Message sent", 200);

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

      const dup = await findDuplicate(conversationId, senderId, clientId);
      if (dup) return success(res, { message: dup }, "Message sent", 200);

      // A scoped agent's first reply would auto-assign them — block it, visibly (audit F-22).
      if (agentId && conversation.status === "pending") {
        const check = await checkAgentAssignable({
          agentId, tenantId, propertyId: conversation.propertyId,
        });
        if (!check.ok) {
          return res.status(check.status).json({ status: "error", code: check.code, message: check.message });
        }
      }

      // First agent reply — open the conversation and assign
      const updates = { $inc: { unreadByVisitor: 1 }, updatedAt: new Date() };
      updates.$set = { aiHandled: false, aiAnsweredAt: null, aiHandoffAt: null }; // a human replied: they have the chat now
      if (conversation.status === "pending") {
        updates.$set.status = "open";
        if (agentId) updates.$set.assignedAgentId = agentId;
      }
      const before = await Conversation.findByIdAndUpdate(conversationId, updates); // returns the old state
      require("../services/newChatAlert.service").cancelForConversation(conversationId); // a person has it: drop any held alert
      if (helply.isTakeover(before)) helply.notifyEvent(conversationId, "agent_joined");
    }

    // Quote of the message being replied to (must be in this same conversation).
    let replyTo;
    if (replyToId) {
      const original = await Message.findOne({ _id: replyToId, conversationId }).lean();
      if (original) {
        replyTo = {
          messageId: original._id,
          senderType: original.senderType,
          type: original.type,
          content: original.deletedAt ? "" : (original.content || "").slice(0, 200),
        };
      }
    }

    let message;
    try {
      message = await Message.create({
        conversationId,
        tenantId,
        senderId,
        senderType,
        type,
        content: content.trim(),
        ...(clientId ? { clientId } : {}),
        ...(replyTo ? { replyTo } : {}),
      });
    } catch (e) {
      // Two simultaneous attempts of the same send: the loser returns the winner.
      if (e && e.code === 11000 && clientId) {
        const dup = await findDuplicate(conversationId, senderId, clientId);
        if (dup) return success(res, { message: dup }, "Message sent", 200);
      }
      throw e;
    }

    if (senderType === "agent") helply.notifyEvent(conversationId, "agent_message", message.content);

    // Broadcast via socket so the widget and other connected clients
    // receive the message in real-time without polling.
    const io = getIO();
    if (io) {
      const agent = senderType === "agent" && senderId !== "system"
        ? await Agent.findById(senderId).select("name avatar").lean()
        : null;

      const socketPayload = {
        message: {
          _id: message._id.toString(),
          conversationId: conversationId.toString(),
          tenantId: tenantId.toString(),
          senderId: senderId.toString(),
          senderType,
          type,
          content: message.content,
          attachments: [],
          replyTo: replyTo
            ? { ...replyTo, messageId: replyTo.messageId.toString() }
            : undefined,
          reactions: [],
          isRead: false,
          createdAt: message.createdAt,
          updatedAt: message.createdAt,
          agent: agent ? { name: agent.name, avatar: agent.avatar } : null,
        },
        conversationId: conversationId.toString(),
      };

      // Emit to conversation room (visitor widget + any agent viewing this chat) and,
      // for visitor-sent messages, also to the tenant room (dashboard unread counts).
      // A single chained emit — not two separate .emit() calls — so an agent socket
      // joined to both rooms (has this conversation open) receives the event exactly
      // once instead of twice. See AUDIT_2026-09-21.md F-01.
      // NOTE: io.to()/.to() returns a NEW BroadcastOperator each call (immutable
      // builder) — it must be reassigned, not just called, or the extra .to() is a
      // no-op and the event silently only reaches the first room.
      let emitter = io.to(conversationRoom(conversationId.toString()));
      if (senderType === "visitor") {
        emitter = emitter.to(tenantRoom(tenantId.toString()));
      }
      emitter.emit("message:new", socketPayload);
    }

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

// ─── Edit / Delete (agent's own messages) ─────────────────────────────────────

const EDIT_WINDOW_MS = 15 * 60 * 1000;

// An agent may change only the human messages they sent themselves. The tenant
// owner's REST messages are stored with senderId "system" (no agent id).
const canModify = (req, message) => {
  if (message.senderType !== "agent" || message.isAi || message.deletedAt) return false;
  const agentId = req.agent?._id ? req.agent._id.toString() : "system";
  return message.senderId === agentId;
};

const broadcastUpdate = (message) => {
  const io = getIO();
  if (!io) return;
  io.to(conversationRoom(message.conversationId.toString())).emit("message:updated", {
    conversationId: message.conversationId.toString(),
    message: {
      _id: message._id.toString(),
      conversationId: message.conversationId.toString(),
      content: message.content,
      attachments: message.attachments || [],
      reactions: message.reactions || [],
      editedAt: message.editedAt,
      deletedAt: message.deletedAt,
      updatedAt: message.updatedAt,
    },
  });
};

const editMessage = async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const content = typeof req.body.content === "string" ? req.body.content.trim() : "";
    if (!content) return badRequest(res, "content is required");
    if (content.length > 5000) return badRequest(res, "content is too long");

    const message = await Message.findOne({ _id: req.params.messageId, tenantId });
    if (!message) return notFound(res, "Message not found");
    if (!canModify(req, message)) return forbidden(res, "You can only edit your own messages");
    if (message.type !== "text") return badRequest(res, "Only text messages can be edited");
    if (Date.now() - message.createdAt.getTime() > EDIT_WINDOW_MS) {
      return badRequest(res, "Messages can only be edited within 15 minutes of sending");
    }

    if (content !== message.content) {
      message.content = content;
      message.editedAt = new Date();
      await message.save();
      broadcastUpdate(message);
    }
    return success(res, { message }, "Message edited");
  } catch (err) {
    console.error("editMessage error:", err);
    return error(res);
  }
};

const deleteMessage = async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const message = await Message.findOne({ _id: req.params.messageId, tenantId });
    if (!message) return notFound(res, "Message not found");
    if (!canModify(req, message)) return forbidden(res, "You can only delete your own messages");

    message.content = "";
    message.attachments = [];
    message.deletedAt = new Date();
    await message.save();
    broadcastUpdate(message);
    return success(res, { message }, "Message deleted");
  } catch (err) {
    console.error("deleteMessage error:", err);
    return error(res);
  }
};

// ─── Reactions ────────────────────────────────────────────────────────────────

const REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "🙏"];

// PUT /messages/:messageId/reaction { emoji }  — sets this agent's reaction;
// an empty / null emoji, or the same emoji again, clears it.
const reactToMessage = async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const emoji = typeof req.body.emoji === "string" ? req.body.emoji : "";
    if (emoji && !REACTIONS.includes(emoji)) return badRequest(res, "Unsupported reaction");

    const message = await Message.findOne({ _id: req.params.messageId, tenantId });
    if (!message) return notFound(res, "Message not found");
    if (message.deletedAt) return badRequest(res, "Message was deleted");

    const agentId = req.agent?._id ? req.agent._id.toString() : "system";
    const current = message.reactions.find((r) => r.agentId === agentId);
    message.reactions = message.reactions.filter((r) => r.agentId !== agentId);
    if (emoji && current?.emoji !== emoji) message.reactions.push({ emoji, agentId });
    await message.save();
    broadcastUpdate(message);
    return success(res, { message }, "Reaction updated");
  } catch (err) {
    console.error("reactToMessage error:", err);
    return error(res);
  }
};

module.exports = { sendMessage, markRead, editMessage, deleteMessage, reactToMessage };
