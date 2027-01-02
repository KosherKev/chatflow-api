const mongoose = require("mongoose");

const conversationSchema = new mongoose.Schema(
  {
    visitorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Visitor",
      required: true,
    },
    propertyId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Property",
      required: true,
    },
    tenantId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Tenant",
      required: true,
    },
    assignedAgentId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Agent",
      default: null,
    },
    status: {
      type: String,
      enum: ["pending", "open", "closed"],
      default: "pending",
      // pending = visitor started, no agent replied yet
      // open    = agent has responded, conversation active
      // closed  = resolved
    },
    // First message preview — auto-set on first message
    subject: {
      type: String,
      default: null,
      maxlength: 100,
    },
    unreadByAgent:   { type: Number, default: 0 },
    unreadByVisitor: { type: Number, default: 0 },
    closedAt: { type: Date, default: null },
    // When offline agents were last emailed/pushed about this conversation. Claimed
    // atomically (see visitor.handler) so a chatty or flooding visitor can't mail-bomb
    // the tenant's staff: one notification per conversation per NOTIFY_COOLDOWN_MS.
    lastAgentNotifiedAt: { type: Date, default: null },
    // "AI agent" is the assignee: it answers every visitor message (no per-chat
    // reply cap), reads the whole history, and the tenant is not notified unless
    // it hands the chat back (can't answer / no credits). assignedAgentId stays null.
    aiHandled: { type: Boolean, default: false },
    // When the AI last answered this chat WITHOUT handing it back (null = never / cleared). The badge
    // skips the chat while this is later than lastVisitorMessageAt (notificationBadge.service); the
    // inbox unread dot (unreadByAgent) is untouched. Cleared by any visitor message, hand-back, agent
    // reply / assign / close, or switching the AI. Legacy chats have neither field and count as before.
    aiAnsweredAt: { type: Date, default: null },
    lastVisitorMessageAt: { type: Date, default: null },
    // Set when the AI handed this chat to people (and they were notified); cleared when a person
    // takes it, it is closed or the AI agent is assigned: makes the handoff alert once-only.
    aiHandoffAt: { type: Date, default: null },
    // Short-lived lock so only one AI reply runs per conversation at a time.
    aiLockUntil: { type: Date, default: null },
    // Held "New chat" alert (see newChatAlert.service): set while the AI has a turn to answer. Claimed
    // atomically by whoever sends it (AI hand-back, AI no-answer, timer, sweeper) or dropped when the
    // AI answers / a person acts. Null = nothing pending.
    pendingAlertAt: { type: Date, default: null },
    pendingAlertKind: { type: String, default: null },
    pendingAlertPreview: { type: String, default: null },
    // When a "New chat" email/push last went out, and when a silent clear was sent for it.
    newChatAlertSentAt: { type: Date, default: null },
    newChatAlertClearedAt: { type: Date, default: null },
    // Helply ticket for this conversation (optional deep link from the inbox).
    helplyTicketId: { type: String, default: null },
  },
  {
    timestamps: true,
  }
);

conversationSchema.index({ tenantId: 1, status: 1 });
conversationSchema.index({ visitorId: 1 });
conversationSchema.index({ propertyId: 1 });
conversationSchema.index({ pendingAlertAt: 1 }, { partialFilterExpression: { pendingAlertAt: { $type: "date" } } });

const Conversation = mongoose.model("Conversation", conversationSchema);
module.exports = Conversation;
