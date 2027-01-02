const Conversation = require("../../models/Conversation");
const Message = require("../../models/Message");
const Agent = require("../../models/Agent");
const Property = require("../../models/Property");
const { conversationRoom, tenantRoom, agentRoom } = require("../rooms");
const emailService = require("../../services/email.service");
const fcmService = require("../../services/fcm.service");
const notificationBadge = require("../../services/notificationBadge.service");
const helply = require("../../services/helply.service");
const { checkAgentAssignable } = require("../../services/agentScope.service");

// @bevingh/fulfillment is ESM-only, so it's loaded with import() (cached after the first call).
const loadFulfillment = () => import("@bevingh/fulfillment");

/**
 * Handles all socket events from the dashboard / mobile app (agent side).
 *
 * Agent sockets authenticate via handshake auth: { token: "<agentJWT>" }
 * After auth socket has: socket.agentId, socket.tenantId, socket.agentRole
 */
const agentHandler = (io, socket) => {
  // ── agent:join ───────────────────────────────────────────────────────────────
  // Agent joins their tenant room and their personal agent room.
  // Called once on dashboard load.
  socket.on("agent:join", async () => {
    try {
      if (!socket.agentId || !socket.tenantId) {
        console.error("agent:join called with missing socket identity — auth may have failed");
        return;
      }
      console.log(`agent:join received ✓ agentId=${socket.agentId} tenantId=${socket.tenantId}`);
      // Join the tenant-wide room (receives all new conversations + messages)
      socket.join(tenantRoom(socket.tenantId));
      // Join personal room for targeted events
      socket.join(agentRoom(socket.agentId));

      // Mark agent as online in DB
      await Agent.findByIdAndUpdate(socket.agentId, {
        isOnline: true,
        lastSeen: new Date(),
      });

      // Someone is online now: held New chat alerts for this tenant are no longer needed.
      require("../../services/newChatAlert.service").cancelForTenant(socket.tenantId);

      // Broadcast presence to all other agents on this tenant
      socket.to(tenantRoom(socket.tenantId)).emit("agent:online", {
        agentId: socket.agentId,
        tenantId: socket.tenantId,
      });

      socket.emit("agent:joined", {
        agentId: socket.agentId,
        tenantId: socket.tenantId,
      });

      // Part A: Broadcast to all open/pending conversation rooms for this tenant (visitor side)
      // We don't await this as it's a fire-and-forget notification
      Conversation.find({
        tenantId: socket.tenantId,
        status: { $in: ["pending", "open"] },
      })
        .select("_id")
        .lean()
        .then((convos) => {
          convos.forEach((convo) => {
            io.to(conversationRoom(convo._id.toString())).emit(
              "agent:status_change",
              { isOnline: true }
            );
          });
        })
        .catch((err) =>
          console.error("agent:join status_change broadcast error", err)
        );
    } catch (err) {
      console.error("agent:join error", err.message);
    }
  });

  // ── agent:join_conversation ──────────────────────────────────────────────────
  // Agent opens a specific conversation on the dashboard.
  // Payload: { conversationId }
  socket.on("agent:join_conversation", async ({ conversationId }) => {
    try {
      // Verify the conversation belongs to this agent's tenant
      const convo = await Conversation.findOne({
        _id: conversationId,
        tenantId: socket.tenantId,
      });
      if (!convo) return;

      socket.join(conversationRoom(conversationId));
      socket.emit("agent:conversation_joined", { conversationId });

      // Mark all visitor messages as read since agent opened the conversation
      await Message.updateMany(
        { conversationId, senderType: "visitor", isRead: false },
        { isRead: true, readAt: new Date() }
      );
      await Conversation.findByIdAndUpdate(conversationId, { unreadByAgent: 0 });

      // Tell the visitor their messages were read
      socket.to(conversationRoom(conversationId)).emit("message:read", {
        conversationId,
        readBy: "agent",
      });
    } catch (err) {
      console.error("agent:join_conversation error", err.message);
    }
  });

  // ── agent:message ────────────────────────────────────────────────────────────
  // Agent sends a message in a conversation.
  // Payload: { conversationId, content }
  socket.on("agent:message", async ({ conversationId, content }) => {
    try {
      if (!content?.trim()) return;

      // Verify conversation belongs to tenant
      const convo = await Conversation.findOne({
        _id: conversationId,
        tenantId: socket.tenantId,
        status: { $in: ["pending", "open"] },
      });
      if (!convo) return;

      // A scoped agent's first reply would auto-assign them — block it, visibly (audit F-22).
      if (convo.status === "pending") {
        const check = await checkAgentAssignable({
          agentId: socket.agentId, tenantId: socket.tenantId, propertyId: convo.propertyId,
        });
        if (!check.ok) {
          socket.emit("conversation:assign_failed", {
            conversationId, code: check.code, reason: check.message,
          });
          return;
        }
      }

      // If conversation was pending, first agent reply opens it
      const updates = { $inc: { unreadByVisitor: 1 }, updatedAt: new Date() };
      updates.$set = { aiHandled: false, aiAnsweredAt: null }; // a human replied: they have the chat now
      if (convo.status === "pending") {
        updates.$set.status = "open";
        updates.$set.assignedAgentId = socket.agentId;
      }
      const before = await Conversation.findByIdAndUpdate(conversationId, updates); // returns the old state
      if (helply.isTakeover(before)) helply.notifyEvent(conversationId, "agent_joined");

      const message = await Message.create({
        conversationId,
        tenantId: socket.tenantId,
        senderId: socket.agentId,
        senderType: "agent",
        type: "text",
        content: content.trim(),
      });

      const agent = await Agent.findById(socket.agentId).select("name avatar");
      helply.notifyEvent(conversationId, "agent_message", message.content);

      // Emit to everyone in the conversation room (visitor + other agents)
      io.to(conversationRoom(conversationId)).emit("message:new", {
        message: {
          _id: message._id,
          conversationId,
          tenantId: socket.tenantId,
          senderId: socket.agentId,
          senderType: "agent",
          type: "text",
          content: message.content,
          attachments: [],
          isRead: false,
          createdAt: message.createdAt,
          updatedAt: message.createdAt,
          agent: agent ? { name: agent.name, avatar: agent.avatar } : null,
        },
        conversationId,
      });

      // Update all agents on tenant about the conversation status change
      if (convo.status === "pending") {
        io.to(tenantRoom(socket.tenantId)).emit("conversation:updated", {
          conversationId,
          status: "open",
          assignedAgentId: socket.agentId,
        });
      }
    } catch (err) {
      console.error("agent:message error", err.message);
    }
  });

  // ── agent:typing ─────────────────────────────────────────────────────────────
  // Payload: { conversationId, isTyping }
  socket.on("agent:typing", ({ conversationId, isTyping }) => {
    if (!conversationId) return;
    socket.to(conversationRoom(conversationId)).emit("agent:typing", {
      conversationId,
      agentId: socket.agentId,
      isTyping: !!isTyping,
    });
  });

  // ── agent:read ───────────────────────────────────────────────────────────────
  // Agent explicitly marks messages as read (e.g. scrolled to bottom)
  // Payload: { conversationId }
  socket.on("agent:read", async ({ conversationId }) => {
    try {
      if (!conversationId) return;

      await Message.updateMany(
        { conversationId, senderType: "visitor", isRead: false },
        { isRead: true, readAt: new Date() }
      );
      await Conversation.findByIdAndUpdate(conversationId, { unreadByAgent: 0 });

      socket.to(conversationRoom(conversationId)).emit("message:read", {
        conversationId,
        readBy: "agent",
        agentId: socket.agentId,
      });
    } catch (err) {
      console.error("agent:read error", err.message);
    }
  });

  // ── agent:assign ─────────────────────────────────────────────────────────────
  // Agent assigns a conversation to themselves (or to another agent)
  // Payload: { conversationId, assignToAgentId? }
  socket.on("agent:assign", async ({ conversationId, assignToAgentId }) => {
    try {
      const targetAgentId = assignToAgentId || socket.agentId;

      // Target must be an active agent of this tenant and (Pro) scoped to the
      // conversation's property (audit F-22). Tell the caller why if not.
      const target = await Conversation.findOne({ _id: conversationId, tenantId: socket.tenantId }).select("propertyId");
      if (!target) return;
      const check = await checkAgentAssignable({
        agentId: targetAgentId, tenantId: socket.tenantId, propertyId: target.propertyId,
      });
      if (!check.ok) {
        socket.emit("conversation:assign_failed", {
          conversationId, code: check.code, reason: check.message,
        });
        return;
      }

      // Use findOneAndUpdate with condition to prevent race condition
      // Only assigns if currently unassigned
      const convo = await Conversation.findOneAndUpdate(
        {
          _id: conversationId,
          tenantId: socket.tenantId,
          assignedAgentId: null,
        },
        { assignedAgentId: targetAgentId, status: "open", aiHandled: false, aiAnsweredAt: null },
        { returnDocument: "after" }
      );

      if (!convo) {
        // Already assigned — emit current assignment back to the agent
        const current = await Conversation.findById(conversationId);
        socket.emit("conversation:assign_failed", {
          conversationId,
          reason: "Already assigned",
          assignedAgentId: current?.assignedAgentId,
        });
        return;
      }

      helply.notifyEvent(convo._id, "agent_joined");

      // Notify everyone on the tenant
      io.to(tenantRoom(socket.tenantId)).emit("conversation:updated", {
        conversationId,
        status: "open",
        assignedAgentId: targetAgentId,
      });

      // Notify the target agent directly
      if (assignToAgentId && assignToAgentId !== socket.agentId) {
        io.to(agentRoom(assignToAgentId)).emit("conversation:assigned_to_you", {
          conversationId,
          assignedBy: socket.agentId,
        });

        // Send assignment email + push to the target agent (fire-and-forget)
        const [targetAgent, assigner] = await Promise.all([
          Agent.findById(assignToAgentId).select("email name fcmTokens"),
          Agent.findById(socket.agentId).select("name"),
        ]);

        if (targetAgent) {
          // Email
          if (await require("../../services/emailVerification.service").notificationsAllowed(socket.tenantId)) emailService.sendConversationAssigned(
            targetAgent.email,
            targetAgent.name,
            assigner?.name || "A team member",
            convo.subject || "New conversation",
            conversationId
          );

          // Push — only if agent has a registered device and is offline
          if (targetAgent.fcmTokens?.length > 0 && !targetAgent.isOnline) {
            const latestToken = targetAgent.fcmTokens[targetAgent.fcmTokens.length - 1].token;
            const [property, badgeCount] = await Promise.all([
              Property.findById(convo.propertyId).select("name").lean(),
              notificationBadge.getBadgeCount(socket.tenantId),
            ]);
            fcmService.sendAssignedPush(
              latestToken,
              assigner?.name || "A team member",
              convo.subject || "New conversation",
              conversationId,
              property?.name,
              badgeCount
            );
          }
        }
      }
    } catch (err) {
      console.error("agent:assign error", err.message);
    }
  });

  // ── agent:close ──────────────────────────────────────────────────────────────
  // Payload: { conversationId }
  socket.on("agent:close", async ({ conversationId } = {}) => {
    try {
      // Conditional transition: only a pending/open conversation can be closed. This
      // used to write status unconditionally, so re-closing a closed conversation
      // overwrote closedAt and re-broadcast conversation:closed (the REST and
      // visitor:close paths already guarded this).
      const { attemptTransition } = await loadFulfillment();
      let convo = null;
      const result = await attemptTransition(
        { entityId: String(conversationId), fromStatuses: ["pending", "open"], toStatus: "closed" },
        async ({ entityId, fromStatuses, toStatus }) => {
          convo = await Conversation.findOneAndUpdate(
            { _id: entityId, tenantId: socket.tenantId, status: { $in: fromStatuses } },
            { status: toStatus, closedAt: new Date(), aiHandled: false, aiAnsweredAt: null },
            { returnDocument: "after" }
          );
          return { matchedCount: convo ? 1 : 0 };
        }
      );
      if (result.outcome !== "transitioned") return; // already closed, not this tenant's, or unknown
      helply.notifyEvent(convo._id, "conversation_closed");
      require("../../services/newChatAlert.service").cancelForConversation(convo._id);

      io.to(conversationRoom(conversationId)).emit("conversation:closed", {
        conversationId,
        closedBy: socket.agentId,
        closedAt: convo.closedAt,
      });

      io.to(tenantRoom(socket.tenantId)).emit("conversation:updated", {
        conversationId,
        status: "closed",
      });
    } catch (err) {
      console.error("agent:close error", err.message);
    }
  });
};

module.exports = agentHandler;
