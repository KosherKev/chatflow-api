const helply = require("../services/helply.service");
const Conversation = require("../models/Conversation");
const Message = require("../models/Message");
const Visitor = require("../models/Visitor");
const Agent = require("../models/Agent");
const { success, error, badRequest, notFound, forbidden } = require("../utils/apiResponse");
const { checkAgentAssignable } = require("../services/agentScope.service");
const { getEffectivePlan } = require("../services/entitlement.service");
const aiCredits = require("../services/aiCredits.service");
const aiReply = require("../services/aiReply.orchestrator");
const { getIO } = require("../socket");
const { tenantRoom } = require("../socket/rooms");

// helper — resolve tenantId from req
const resolveTenantId = (req) =>
  (req.tenant?._id || req.agent?.tenantId).toString();

// ─── List Conversations ───────────────────────────────────────────────────────

const listConversations = async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const {
      status,        // filter: pending | open | closed
      assignedTo,    // filter: agentId or "me" or "unassigned"
      propertyId,    // filter by property
      page = 1,
      limit = 20,
      search,        // search by subject
    } = req.query;

    const query = { tenantId };

    // `status` also accepts a comma-separated list (e.g. "pending,open") so
    // the client's merged "Inbox" view (everything not yet closed) is one
    // query instead of two, with skip/limit applied correctly server-side.
    if (status) {
      const statuses = String(status)
        .split(",")
        .map((s) => s.trim())
        .filter((s) => ["pending", "open", "closed"].includes(s));
      if (statuses.length === 1) query.status = statuses[0];
      else if (statuses.length > 1) query.status = { $in: statuses };
    }
    if (propertyId) query.propertyId = propertyId;

    if (assignedTo === "me") {
      const agentId = req.agent?._id || null;
      if (agentId) query.assignedAgentId = agentId;
    } else if (assignedTo === "unassigned") {
      query.assignedAgentId = null;
    } else if (assignedTo) {
      query.assignedAgentId = assignedTo;
    }

    if (search) {
      query.subject = { $regex: search, $options: "i" };
    }

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const [conversations, total] = await Promise.all([
      Conversation.find(query)
        .populate("visitorId", "visitorId metadata browser os currentPage lastSeen")
        .populate("assignedAgentId", "name email avatar")
        .populate("propertyId", "name widgetId")
        .sort({ updatedAt: -1 })
        .skip(skip)
        .limit(parseInt(limit)),
      Conversation.countDocuments(query),
    ]);

    // Attach the most recent message to each conversation for preview display.
    const conversationIds = conversations.map((c) => c._id);
    const lastMessages = await Message.aggregate([
      { $match: { conversationId: { $in: conversationIds } } },
      { $sort: { createdAt: -1 } },
      {
        $group: {
          _id: "$conversationId",
          content: { $first: "$content" },
          senderType: { $first: "$senderType" },
          createdAt: { $first: "$createdAt" },
        },
      },
    ]);
    const lastMessageMap = {};
    lastMessages.forEach((m) => {
      lastMessageMap[m._id.toString()] = {
        content: m.content,
        senderType: m.senderType,
        createdAt: m.createdAt,
      };
    });

    const enriched = conversations.map((c) => {
      const obj = c.toObject();
      obj.lastMessage = lastMessageMap[c._id.toString()] || null;
      return obj;
    });

    return success(res, {
      conversations: enriched,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total,
        totalPages: Math.ceil(total / parseInt(limit)),
      },
    });
  } catch (err) {
    console.error("listConversations error:", err);
    return error(res);
  }
};

// ─── Get Single Conversation ──────────────────────────────────────────────────

const getConversation = async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);

    const conversation = await Conversation.findOne({
      _id: req.params.conversationId,
      tenantId,
    })
      .populate("visitorId", "visitorId metadata browser os currentPage geo lastSeen firstSeen")
      .populate("assignedAgentId", "name email avatar isOnline")
      .populate("propertyId", "name widgetId domain settings");

    if (!conversation) return notFound(res, "Conversation not found");

    // Same preview shape as the list: the app swaps this record into its inbox row.
    const last = await Message.findOne({ conversationId: conversation._id })
      .sort({ createdAt: -1 })
      .select("content senderType createdAt");
    const obj = conversation.toObject();
    obj.lastMessage = last ? { content: last.content, senderType: last.senderType, createdAt: last.createdAt } : null;

    return success(res, { conversation: obj });
  } catch (err) {
    console.error("getConversation error:", err);
    return error(res);
  }
};

// ─── Assign Conversation ──────────────────────────────────────────────────────

const assignConversation = async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const { conversationId } = req.params;
    const { agentId, force = false } = req.body;

    if (!agentId) return badRequest(res, "agentId is required");

    // Reassigning someone else's chat (force) is an owner/admin action.
    const role = req.agent ? req.agent.role : "owner";
    if (force && role === "agent") return forbidden(res, "Only an owner or admin can reassign a conversation");

    if (agentId === "ai") return assignToAi(req, res, tenantId, conversationId);

    // Verify the agent belongs to this tenant and (Pro) is scoped to this
    // conversation's property (audit F-22).
    const target = await Conversation.findOne({ _id: conversationId, tenantId }).select("propertyId");
    if (!target) return notFound(res, "Conversation not found");
    const check = await checkAgentAssignable({ agentId, tenantId, propertyId: target.propertyId });
    if (!check.ok) {
      return res.status(check.status).json({ status: "error", code: check.code, message: check.message });
    }

    // Build the match query:
    // By default only assign if unassigned (prevents race conditions).
    // If force:true (owner/admin only) allow reassignment.
    const matchQuery = { _id: conversationId, tenantId };
    if (!force) matchQuery.assignedAgentId = null;

    const before = await Conversation.findOneAndUpdate(
      matchQuery,
      { assignedAgentId: agentId, status: "open", aiHandled: false, aiAnsweredAt: null, aiHandoffAt: null },
      { returnDocument: "before" }
    );

    if (!before) {
      // Already assigned — return current state
      const current = await Conversation.findOne({ _id: conversationId, tenantId })
        .populate("assignedAgentId", "name email avatar");
      if (!current) return notFound(res, "Conversation not found");

      return badRequest(res, "Conversation is already assigned. Use force:true to reassign.", {
        assignedAgent: current.assignedAgentId,
      });
    }

    // Re-assigning the person who already has the open chat changes nothing, so Helply isn't told again.
    const unchanged = String(before.assignedAgentId) === String(agentId) && before.status === "open" && !before.aiHandled;
    if (!unchanged) helply.notifyEvent(before._id, "agent_joined");
    require("../services/newChatAlert.service").cancelForConversation(before._id); // a person has it

    const conversation = await Conversation.findById(before._id)
      .populate("assignedAgentId", "name email avatar")
      .populate("visitorId", "visitorId metadata");
    return success(res, { conversation }, "Conversation assigned successfully");
  } catch (err) {
    console.error("assignConversation error:", err);
    return error(res);
  }
};

// Assign the conversation to the AI agent: it answers what is pending right now
// and every message after. Needs Pro and AI credits.
const assignToAi = async (req, res, tenantId, conversationId) => {
  const target = await Conversation.findOne({ _id: conversationId, tenantId });
  if (!target) return notFound(res, "Conversation not found");
  if (target.status === "closed") return badRequest(res, "Reopen the conversation first");
  if ((await getEffectivePlan(tenantId)) !== "pro") {
    return res.status(403).json({ status: "error", code: "AI_REQUIRES_PRO", message: "The AI agent is a Pro feature." });
  }
  if ((await aiCredits.getBalance(tenantId)) <= 0) {
    return res.status(402).json({ status: "error", code: "NO_AI_CREDITS", message: "No AI credits left. Add credits to use the AI agent." });
  }
  const before = await Conversation.findOneAndUpdate(
    { _id: conversationId, tenantId },
    { assignedAgentId: null, status: "open", aiHandled: true, aiAnsweredAt: null, aiHandoffAt: null },
    { returnDocument: "before" }
  );
  if (!before) return notFound(res, "Conversation not found"); // deleted between the lookup and the update
  require("../services/newChatAlert.service").cancelForConversation(before._id);
  // No person is on the chat any more. Helply has no "give back to the AI" event: agent_left
  // is the closest, and Helply itself decides whether its AI may answer again.
  if (!before.aiHandled) helply.notifyEvent(before._id, "agent_left");

  const conversation = await Conversation.findById(before._id)
    .populate("assignedAgentId", "name email avatar")
    .populate("visitorId", "visitorId metadata");

  const io = getIO();
  io?.to(tenantRoom(String(tenantId))).emit("conversation:updated", {
    conversationId: String(conversation._id), status: "open", aiHandled: true, assignedAgentId: null,
  });
  // Answer whatever the visitor is still waiting on; never blocks or fails the request.
  aiReply.answerPending({ io, conversationId: conversation._id }).catch((e) => console.error("answerPending failed:", e.message));
  return success(res, { conversation }, "Assigned to the AI agent");
};

// ─── Close Conversation ───────────────────────────────────────────────────────

const closeConversation = async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);

    const conversation = await Conversation.findOneAndUpdate(
      { _id: req.params.conversationId, tenantId, status: { $ne: "closed" } },
      { status: "closed", closedAt: new Date(), aiHandled: false, aiAnsweredAt: null, aiHandoffAt: null },
      { returnDocument: "after" }
    );

    if (!conversation) return notFound(res, "Conversation not found or already closed");

    helply.notifyEvent(conversation._id, "conversation_closed");
    require("../services/newChatAlert.service").cancelForConversation(conversation._id);
    return success(res, { conversation }, "Conversation closed");
  } catch (err) {
    console.error("closeConversation error:", err);
    return error(res);
  }
};

// ─── Reopen Conversation ──────────────────────────────────────────────────────

const reopenConversation = async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);

    const conversation = await Conversation.findOneAndUpdate(
      { _id: req.params.conversationId, tenantId, status: "closed" },
      { status: "open", closedAt: null },
      { returnDocument: "after" }
    );

    if (!conversation) return notFound(res, "Conversation not found or not closed");

    helply.notifyEvent(conversation._id, "conversation_reopened");
    return success(res, { conversation }, "Conversation reopened");
  } catch (err) {
    console.error("reopenConversation error:", err);
    return error(res);
  }
};

// ─── Get Messages for Conversation (Agent side) ───────────────────────────────

const getMessages = async (req, res) => {
  try {
    const tenantId = resolveTenantId(req);
    const { conversationId } = req.params;
    const { page = 1, limit = 30, since } = req.query;

    // Verify conversation belongs to tenant
    const conversation = await Conversation.findOne({ _id: conversationId, tenantId });
    if (!conversation) return notFound(res, "Conversation not found");

    const query = { conversationId };
    if (since) query.createdAt = { $gt: new Date(since) };

    const limitNum = parseInt(limit);
    const pageNum = parseInt(page);

    const total = await Message.countDocuments({ conversationId });

    // Messages are always returned oldest-first (ascending) for direct
    // chronological rendering by both clients. But "page 1" must mean the
    // MOST RECENT `limit` messages, with higher page numbers walking further
    // into the past — not the other way around. With an ascending sort that
    // means `skip` has to be counted back from the end of the conversation,
    // not from the start. The naive `skip = (page-1)*limit` used to return the
    // OLDEST slice on page 1, inverting "most recent" and "load more" for any
    // conversation with more than one page of messages. See
    // AUDIT_2026-09-21.md F-02. (When `since` is set this is a delta/catch-up
    // fetch, not a "most recent page" request, so it keeps simple forward
    // paging — there's no recency ambiguity once you already have a cursor.)
    let skip, take;
    if (since) {
      skip = (pageNum - 1) * limitNum;
      take = limitNum;
    } else {
      const end = Math.max(0, total - (pageNum - 1) * limitNum);
      skip = Math.max(0, end - limitNum);
      take = Math.max(0, end - skip);
    }

    const rawMessages = await Message.find(query)
      .select("_id conversationId tenantId senderId senderType type content attachments replyTo reactions isRead readAt editedAt deletedAt createdAt updatedAt")
      .sort({ createdAt: 1 })
      .skip(skip)
      .limit(take)
      .lean();

    // Prune attachment fields (omit publicId/internal metadata)
    const messages = rawMessages.map((m) => {
      if (Array.isArray(m.attachments) && m.attachments.length > 0) {
        m.attachments = m.attachments.map((a) => ({
          url: a.url,
          type: a.type,
          name: a.name,
          size: a.size,
        }));
      }
      return m;
    });

    // Mark visitor messages as read since agent is fetching them
    await Message.updateMany(
      { conversationId, senderType: "visitor", isRead: false },
      { isRead: true, readAt: new Date() }
    );
    await Conversation.findByIdAndUpdate(conversationId, { unreadByAgent: 0 });

    return success(res, {
      messages,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        totalPages: Math.ceil(total / limitNum),
      },
    });
  } catch (err) {
    console.error("getMessages error:", err);
    return error(res);
  }
};

module.exports = {
  listConversations,
  getConversation,
  assignConversation,
  closeConversation,
  reopenConversation,
  getMessages,
};
