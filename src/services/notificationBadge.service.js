/**
 * App icon badge count — the number of conversations currently awaiting a
 * reply for a tenant. Agents don't have per-agent inboxes (F-22 scoping is an
 * assignment guard, not a visibility filter — see agentScope.service.js), so
 * every agent of a tenant sees the same inbox and gets the same badge number.
 */

const Conversation = require("../models/Conversation");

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
    // Same count, minus one chat: used by the silent "clear" push, whose chat the AI just answered.
    ...(excludeConversationId ? { _id: { $ne: excludeConversationId } } : {}),
  });
};

module.exports = { getBadgeCount };
