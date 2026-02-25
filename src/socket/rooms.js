/**
 * Centralised room name factories.
 * Every part of the codebase that joins or emits to a room
 * must use these helpers — never hardcode room strings.
 */

// All active agents for a tenant join this room.
// Used to broadcast new conversations and presence updates.
const tenantRoom = (tenantId) => `tenant:${tenantId}`;

// Visitor + assigned agent join this room.
// All messages for a conversation flow through here.
const conversationRoom = (conversationId) => `conversation:${conversationId}`;

// A per-agent private room — for targeted notifications (e.g. assigned to you).
const agentRoom = (agentId) => `agent:${agentId}`;

module.exports = { tenantRoom, conversationRoom, agentRoom };
