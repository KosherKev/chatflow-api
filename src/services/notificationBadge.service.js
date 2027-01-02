/**
 * App icon badge count — the number of conversations currently awaiting a
 * reply for a tenant. Agents don't have per-agent inboxes (F-22 scoping is an
 * assignment guard, not a visibility filter — see agentScope.service.js), so
 * every agent of a tenant sees the same inbox and gets the same badge number.
 */

const Conversation = require("../models/Conversation");

// The one place the "AI answered, nobody needed" rule lives: a chat with aiAnsweredAt set and later
// than the visitor's last message does not count. No marker (every legacy chat) = counts as before.
const notAiAnswered = {
  $or: [
    { aiAnsweredAt: null },
    { $expr: { $lte: ["$aiAnsweredAt", "$lastVisitorMessageAt"] } },
  ],
};

/**
 * Marks a chat as answered by the AI (no hand-back). Only while no person has it and only if the
 * visitor has not written anything newer than the message that was answered.
 */
const markAiAnswered = async (conversationId, answeredMessageAt) => {
  const r = await Conversation.updateOne(
    {
      _id: conversationId,
      status: { $in: ["pending", "open"] },
      assignedAgentId: null,
      aiHandoffAt: null,
      $or: [{ lastVisitorMessageAt: null }, { lastVisitorMessageAt: { $lte: answeredMessageAt } }],
    },
    { $set: { aiAnsweredAt: new Date() } }
  );
  return r.modifiedCount > 0;
};

/**
 * @param {string|import("mongoose").Types.ObjectId} tenantId
 * @param {{excludeConversationId?: any}} [opts]
 * @returns {Promise<number>}
 */
const getBadgeCount = async (tenantId, { excludeConversationId } = {}) => {
  return Conversation.countDocuments({
    tenantId,
    status: { $in: ["pending", "open"] },
    unreadByAgent: { $gt: 0 },
    ...notAiAnswered,
    // Same count, minus one chat: used by the silent "clear" push, whose chat the AI just answered.
    ...(excludeConversationId ? { _id: { $ne: excludeConversationId } } : {}),
  });
};

module.exports = { getBadgeCount, markAiAnswered, notAiAnswered };
