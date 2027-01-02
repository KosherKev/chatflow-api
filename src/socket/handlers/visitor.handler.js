const jwt = require("jsonwebtoken");
const Visitor = require("../../models/Visitor");
const Conversation = require("../../models/Conversation");
const Message = require("../../models/Message");
const Property = require("../../models/Property");
const Agent = require("../../models/Agent");
const { conversationRoom, tenantRoom } = require("../rooms");
const emailService = require("../../services/email.service");
const fcmService = require("../../services/fcm.service");
const notificationBadge = require("../../services/notificationBadge.service");
const { isWithinOperatingHours } = require("../../utils/operatingHours");
const aiReply = require("../../services/aiReply.orchestrator");
const { visitorLabel } = require("../../utils/visitorLabel");
const { isObjectIdString, isWidgetId } = require("../../utils/visitorSecurity");
const flood = require("../../services/floodControl.service");
const helply = require("../../services/helply.service");
const newChatAlert = require("../../services/newChatAlert.service");

/**
 * Handles all socket events from the widget (visitor side).
 *
 * A visitor socket must authenticate by sending a valid visitorToken
 * in the handshake auth: { token: "<visitorToken>" }
 *
 * After auth the socket is identified by socket.visitorId and socket.propertyId
 */
const visitorHandler = (io, socket) => {
  // Every event below names a conversation. NONE of them may act on a room or
  // document the visitor doesn't own: a visitor token is only proof of THIS
  // visitor. Ownership is checked once per conversation and remembered for the
  // life of the socket (ownership never changes), so per-keystroke events stay cheap.
  const owned = new Set();
  let visitorDocId = null;
  const ownsConversation = async (conversationId) => {
    if (!isObjectIdString(conversationId)) return false; // rejects {$ne:null}, arrays, numbers
    if (owned.has(conversationId)) return true;
    if (!visitorDocId) {
      const v = await Visitor.findOne({ visitorId: socket.visitorId }).select("_id");
      if (!v) return false;
      visitorDocId = v._id;
    }
    const convo = await Conversation.findOne({ _id: conversationId, visitorId: visitorDocId }).select("_id");
    if (!convo) return false;
    owned.add(conversationId);
    return true;
  };

  // Cheap events (typing, presence, read receipts) are throttled per CONNECTION:
  // each one fans out to agents, so an unthrottled loop of them is a flood too.
  // Over the limit they are dropped silently (they are best-effort signals).
  const eventAllowed = () => flood.socketEvent(socket.id).ok;
  socket.on("disconnect", () => flood.forget(`se:${socket.id}`));

  // Tell the sender a message was NOT accepted, so the widget can un-render the
  // optimistic bubble instead of showing a message that never arrived.
  const reject = (reason, extra = {}) => socket.emit("visitor:message_rejected", { reason, ...extra });

  // ── visitor:join ────────────────────────────────────────────────────────────
  // Visitor joins (or creates) their conversation room.
  // Payload: { conversationId? } — optional if resuming
  socket.on("visitor:join", async ({ conversationId } = {}) => {
    try {
      if (!eventAllowed()) return;
      if (conversationId) {
        if (!(await ownsConversation(conversationId))) return;

        socket.join(conversationRoom(conversationId));
        socket.currentConversationId = conversationId;
        socket.emit("visitor:joined", { conversationId });

        // Notify agents in this conversation that the visitor is now online
        socket.to(conversationRoom(conversationId)).emit("visitor:online", {
          conversationId,
          visitorId: socket.visitorId,
        });
      }
      // If no conversationId provided, visitor is in the widget but hasn't sent
      // a message yet — no room to join until first message creates a conversation
    } catch (err) {
      console.error("visitor:join error", err.message);
    }
  });

  // ── visitor:message ──────────────────────────────────────────────────────────
  // Visitor sends a message. Creates a conversation if one doesn't exist.
  // Payload: { content, widgetId, conversationId? }
  socket.on("visitor:message", async ({ content, widgetId, conversationId, clientId } = {}) => {
    // `clientId` is the widget's temp id for its optimistic bubble; it is only ever
    // echoed back in a rejection so the widget can un-render the right message.
    const cid = typeof clientId === "string" ? clientId.slice(0, 64) : undefined;
    const rej = (reason, extra) => reject(reason, { ...extra, ...(cid ? { clientId: cid } : {}) });
    try {
      if (typeof content !== "string" || !content.trim()) return;
      if (content.length > flood.MAX_MESSAGE_CHARS) return rej("too_long", { max: flood.MAX_MESSAGE_CHARS });
      if (!isWidgetId(widgetId)) return;
      // Flood control, cheapest check first (memory only, before any DB work). Keyed
      // by the VISITOR so reconnecting doesn't reset it.
      const perVisitor = flood.visitorMessage(socket.visitorId);
      if (!perVisitor.ok) return rej("rate_limited", { retryAfterMs: perVisitor.retryAfterMs });
      if (conversationId !== undefined && conversationId !== null && !isObjectIdString(conversationId)) return;

      const property = await Property.findOne({ widgetId, isActive: true });
      if (!property) return;
      // The token was issued for one property; it can't be used to post to another.
      if (socket.propertyId && String(property._id) !== String(socket.propertyId)) return;
      // Backstop: a swarm of minted visitors can't collectively flood one property.
      const perProperty = flood.propertyMessage(String(property._id));
      if (!perProperty.ok) return rej("rate_limited", { retryAfterMs: perProperty.retryAfterMs });

      const visitor = await Visitor.findOne({
        visitorId: socket.visitorId,
        propertyId: property._id,
      });
      if (!visitor) return;

      let convo;

      if (conversationId) {
        convo = await Conversation.findOne({
          _id: conversationId,
          visitorId: visitor._id,
          status: { $in: ["pending", "open"] },
        });
      }

      let isNewConvo = false;
      let shouldNotify = true; // a brand-new conversation always notifies; see the claim below for existing ones
      // Create a new conversation if none exists or provided one is closed
      if (!convo) {
        // Every new conversation notifies the whole tenant, so creating them is capped
        // far tighter than messages (a visitor can still have several — audit F-16).
        const perConvo = flood.visitorNewConversation(socket.visitorId);
        if (!perConvo.ok) return rej("too_many_conversations", { retryAfterMs: perConvo.retryAfterMs });
        convo = await Conversation.create({
          visitorId: visitor._id,
          propertyId: property._id,
          tenantId: property.tenantId,
          status: "pending",
          subject: content.substring(0, 100), // first message = subject
          unreadByAgent: 1,
          lastVisitorMessageAt: new Date(),
          lastAgentNotifiedAt: new Date(), // this message notifies; start the cooldown now
        });
        isNewConvo = true;

        // Join the new conversation room
        socket.join(conversationRoom(convo._id.toString()));
        socket.currentConversationId = convo._id.toString();

        // Notify all agents of this tenant about the new conversation
        io.to(tenantRoom(property.tenantId.toString())).emit("conversation:new", {
          conversation: {
            _id: convo._id,
            visitorId: visitor._id,
            propertyId: property._id,
            tenantId: property.tenantId,
            status: "pending",
            subject: convo.subject,
            unreadByAgent: 1,
            createdAt: convo.createdAt,
          },
          visitor: {
            visitorId: visitor.visitorId,
            metadata: visitor.metadata,
            browser: visitor.browser,
            currentPage: visitor.currentPage,
          },
        });
      } else {
        // Existing conversation — increment unread for agent
        await Conversation.findByIdAndUpdate(convo._id, {
          $inc: { unreadByAgent: 1 },
          $set: { aiAnsweredAt: null, lastVisitorMessageAt: new Date() }, // visitor wrote again: counts for the badge again
          updatedAt: new Date(),
        });

        // Ensure visitor is in the room
        if (!socket.currentConversationId) {
          socket.join(conversationRoom(convo._id.toString()));
          socket.currentConversationId = convo._id.toString();
        }

        // Agents are emailed/pushed at most once per conversation per cooldown. The claim
        // is one atomic conditional update, so concurrent messages notify exactly once
        // and it holds across API instances. NOTIFY_COOLDOWN_MS=0 restores per-message.
        const cooldown = Number(process.env.NOTIFY_COOLDOWN_MS ?? 5 * 60 * 1000);
        const cutoff = new Date(Date.now() - cooldown);
        const claimed = await Conversation.findOneAndUpdate(
          { _id: convo._id, $or: [{ lastAgentNotifiedAt: null }, { lastAgentNotifiedAt: { $lte: cutoff } }] },
          { $set: { lastAgentNotifiedAt: new Date() } },
          { returnDocument: "before" }
        ).select("_id");
        shouldNotify = !!claimed && !convo.aiHandled; // AI-handled chats stay silent until handed back

        // ── Push notification for assigned agent if they are offline ───────────
        // Only fires when there is an assigned agent who is currently offline.
        // New conversations (no assignedAgentId) are handled via the onlineAgent
        // block below — all offline agents get notified there instead.
        if (shouldNotify && convo.assignedAgentId) {
          const assignedAgent = await Agent.findOne({
            _id: convo.assignedAgentId,
            isOnline: false,
            status: "active",
          }).select("fcmTokens").lean();

          if (assignedAgent?.fcmTokens?.length > 0) {
            const visitorName = visitorLabel(visitor);
            const latestToken = assignedAgent.fcmTokens[assignedAgent.fcmTokens.length - 1].token;
            const badgeCount = await notificationBadge.getBadgeCount(property.tenantId);
            fcmService.sendNewMessagePush(
              latestToken,
              null,              // agentName not needed for the notification copy
              visitorName,
              content.trim(),
              convo._id.toString(),
              property.name,
              badgeCount
            );
          }
        }
      }

      // Save the message
      const message = await Message.create({
        conversationId: convo._id,
        tenantId: property.tenantId,
        senderId: visitor.visitorId,
        senderType: "visitor",
        type: "text",
        content: content.trim(),
      });

      // Broadcast message to the conversation room (visitor + any agent with this
      // conversation open) AND the tenant room (dashboard list/unread counts) in a
      // SINGLE emit call. Socket.IO dedupes recipients within one multi-room emit,
      // so an agent socket joined to both rooms (every agent who has this specific
      // conversation open — agent:join puts them in the tenant room, and
      // agent:join_conversation additionally puts them in the conversation room)
      // still receives the event exactly once. Two separate .emit() calls here
      // previously double-delivered message:new to any such agent — see
      // AUDIT_2026-09-21.md F-01.
      io.to(conversationRoom(convo._id.toString()))
        .to(tenantRoom(property.tenantId.toString()))
        .emit("message:new", {
          message: {
            _id: message._id,
            conversationId: convo._id,
            tenantId: property.tenantId,
            senderId: visitor.visitorId,
            senderType: "visitor",
            type: "text",
            content: message.content,
            attachments: [],
            isRead: false,
            createdAt: message.createdAt,
            updatedAt: message.createdAt,
          },
          conversationId: convo._id,
        });

      // Auto-response (pro feature) — if enabled and no agent is online
      const onlineAgent = await Agent.findOne({
        tenantId: property.tenantId,
        isOnline: true,
        status: "active",
      });

      let agentsNotified = false; // this message already sent the New chat email/push
      let alertHeld = false;      // the New chat alert is waiting on the AI's outcome (newChatAlert.service)
      if (!onlineAgent && shouldNotify) {
        // Fetch all offline active agents with their FCM tokens + email
        const offlineAgents = await Agent.find({
          tenantId: property.tenantId,
          status: "active",
          isOnline: false,
        }).select("email fcmTokens").lean();

        if (offlineAgents.length > 0) {
          // If the AI will try to answer, hold the alert for its turn: nobody needs to be told about a chat
          // the AI resolves. Anything else (AI won't run, hold switched off) sends it now, as before.
          if (newChatAlert.holdEnabled() && await aiReply.willAttempt({
            property, conversationId: convo._id, content: content.trim(), agentOnline: false,
          })) {
            alertHeld = await newChatAlert.hold(convo._id, { preview: content.substring(0, 80) });
          }
          if (!alertHeld) {
            agentsNotified = true;
            // Always the CURRENT message, not convo.subject (the conversation's very first message)
            // for the push: this fires again on every cooldown-lapsed follow-up (see `shouldNotify`).
            await newChatAlert.sendNow({
              tenantId: property.tenantId,
              conversationId: convo._id,
              propertyName: property.name,
              subject: convo.subject,
              preview: content.substring(0, 80),
              visitorMetadata: visitor.metadata,
              offlineAgents,
            });
          }
        }
      }

      // AI auto-reply (Pro): answers from the property's knowledge base while no
      // agent is online. If it posted anything, skip the static auto-response so the
      // visitor doesn't get two replies. Never throws (see aiReply.orchestrator).
      let aiHandled = false;
      // Always asked, even with an agent online: a Helply-linked property still records the message.
      const aiResult = await aiReply.maybeReply({
        io, property, conversationId: convo._id, content: content.trim(), agentOnline: !!onlineAgent, agentsNotified, alertHeld,
      });
      aiHandled = aiResult.handled;

      // Settle the held alert / clear a sent one, from the AI's outcome. handBack has already claimed
      // the hold (and sent its single notification) when the AI handed the chat back, so each of these
      // is then a no-op. Never blocks the reply path on failure.
      try {
        if (aiResult.handled && (aiResult.kind === "answer" || aiResult.kind === "greeting")) {
          // Answered without a hand-back: stop counting it in the badge (until the visitor writes again).
          // Before the clear push, which computes its badge number from the same rule.
          await notificationBadge.markAiAnswered(convo._id, message.createdAt);
          await newChatAlert.dropHeld(convo._id);          // answered: nothing to tell anyone
          await newChatAlert.clearIfAlerted(convo._id);    // already told (slow AI / timer): take it back
        } else if (alertHeld) {
          if (aiResult.reason === "handoff") await newChatAlert.dropHeld(convo._id); // a person took over
          else await newChatAlert.release(convo._id, "ai_no_answer");                // no answer: tell them now
        }
      } catch (e) {
        console.error("settle new-chat alert failed:", e.message);
      }

      if (isNewConvo && !onlineAgent && !aiHandled && property.settings.autoResponse?.enabled && property.settings.autoResponse.message) {
        // Only fire auto-response if within operating hours
        if (isWithinOperatingHours(property.settings.operatingHours)) {
          const autoMsg = await Message.create({
            conversationId: convo._id,
            tenantId: property.tenantId,
            senderId: "system",
            senderType: "agent",
            type: "text",
            content: property.settings.autoResponse.message,
            isRead: false,
          });

          await Conversation.findByIdAndUpdate(convo._id, {
            $inc: { unreadByVisitor: 1 },
          });

          io.to(conversationRoom(convo._id.toString())).emit("message:new", {
            message: {
              _id: autoMsg._id,
              conversationId: convo._id,
              senderId: "system",
              senderType: "agent",
              type: "text",
              content: autoMsg.content,
              isRead: false,
              createdAt: autoMsg.createdAt,
            },
            conversationId: convo._id,
            isAutoResponse: true,
          });
        }
      }
    } catch (err) {
      console.error("visitor:message error", err.message);
    }
  });

  // ── visitor:typing ───────────────────────────────────────────────────────────
  // Payload: { conversationId, isTyping }
  socket.on("visitor:typing", async ({ conversationId, isTyping } = {}) => {
    try {
      if (!eventAllowed()) return;
      if (!(await ownsConversation(conversationId))) return;
      socket.to(conversationRoom(conversationId)).emit("visitor:typing", {
        conversationId,
        isTyping: !!isTyping,
      });
    } catch (err) {
      console.error("visitor:typing error", err.message);
    }
  });

  // Panel open → broadcast visitor:online
  socket.on("visitor:panel_open", async ({ conversationId } = {}) => {
    try {
      if (!eventAllowed()) return;
      if (!(await ownsConversation(conversationId))) return;
      socket.join(conversationRoom(conversationId));
      io.to(conversationRoom(conversationId)).emit("visitor:online", {
        conversationId,
        visitorId: socket.visitorId,
      });
    } catch (err) {
      console.error("visitor:panel_open error", err.message);
    }
  });

  // Panel close → broadcast visitor:offline
  socket.on("visitor:panel_close", async ({ conversationId } = {}) => {
    try {
      if (!eventAllowed()) return;
      if (!(await ownsConversation(conversationId))) return;
      io.to(conversationRoom(conversationId)).emit("visitor:offline", {
        conversationId,
        visitorId: socket.visitorId,
      });
    } catch (err) {
      console.error("visitor:panel_close error", err.message);
    }
  });

  // ── visitor:read ─────────────────────────────────────────────────────────────
  // Visitor has read messages — reset unread counter
  // Payload: { conversationId }
  socket.on("visitor:read", async ({ conversationId } = {}) => {
    try {
      if (!eventAllowed()) return;
      if (!(await ownsConversation(conversationId))) return;

      await Message.updateMany(
        { conversationId, senderType: "agent", isRead: false },
        { isRead: true, readAt: new Date() }
      );
      await Conversation.findByIdAndUpdate(conversationId, { unreadByVisitor: 0 });

      // Tell agents in this conversation that visitor has read
      socket.to(conversationRoom(conversationId)).emit("message:read", {
        conversationId,
        readBy: "visitor",
      });
    } catch (err) {
      console.error("visitor:read error", err.message);
    }
  });

  // ── visitor:close ─────────────────────────────────────────────────────────────
  // Visitor-initiated end of a conversation (audit F-14 — previously only
  // agents could close a conversation; the widget had no equivalent action).
  // Mirrors agent.handler.js's agent:close, scoped to conversations owned by
  // this visitor rather than by tenantId.
  // Payload: { conversationId }
  socket.on("visitor:close", async ({ conversationId } = {}) => {
    try {
      if (!isObjectIdString(conversationId)) return;

      const visitor = await Visitor.findOne({ visitorId: socket.visitorId });
      if (!visitor) return;

      const convo = await Conversation.findOneAndUpdate(
        { _id: conversationId, visitorId: visitor._id, status: { $ne: "closed" } },
        { status: "closed", closedAt: new Date(), aiHandled: false, aiAnsweredAt: null, aiHandoffAt: null },
        { returnDocument: "after" }
      );
      if (!convo) return; // not found, not this visitor's, or already closed
      helply.notifyEvent(convo._id, "conversation_closed");
      newChatAlert.cancelForConversation(convo._id);

      io.to(conversationRoom(conversationId)).emit("conversation:closed", {
        conversationId,
        closedBy: "visitor",
        closedAt: convo.closedAt,
      });

      // Keep the agent dashboard's conversation list in sync in real time,
      // same as the agent-initiated close path.
      io.to(tenantRoom(convo.tenantId.toString())).emit("conversation:updated", {
        conversationId,
        status: "closed",
      });
    } catch (err) {
      console.error("visitor:close error", err.message);
    }
  });

  // ── disconnect → visitor:offline ─────────────────────────────────────────────
  // When the visitor closes the widget or navigates away the socket disconnects.
  // We emit visitor:offline to the conversation room so the agent's UI can show
  // that the visitor is no longer present.
  socket.on("disconnect", async () => {
    try {
      if (!socket.currentConversationId) return;

      // Update lastSeen on the visitor record
      await Visitor.findOneAndUpdate(
        { visitorId: socket.visitorId },
        { lastSeen: new Date() }
      );

      // Notify agents in the active conversation
      socket.to(conversationRoom(socket.currentConversationId)).emit("visitor:offline", {
        conversationId: socket.currentConversationId,
        visitorId: socket.visitorId,
        lastSeen: new Date(),
      });
    } catch (err) {
      console.error("visitor disconnect error:", err.message);
    }
  });
};

module.exports = visitorHandler;
