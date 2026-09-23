/**
 * Decides whether and how the AI answers a visitor message (AI plan §5).
 * Never throws: a failure here must never break message delivery. Returns
 * { handled } — `handled: true` means an AI message (answer or the fallback)
 * was posted, so the caller should skip the static auto-response.
 *
 * Order matters for cost: every free check first, retrieval next (free), only
 * then reserve a credit (atomic), call the model, re-check for a human, post.
 */
const Conversation = require("../models/Conversation");
const Message = require("../models/Message");
const Agent = require("../models/Agent");
const Property = require("../models/Property");
const { conversationRoom, tenantRoom } = require("../socket/rooms");
const { getEffectivePlan } = require("./entitlement.service");
const credits = require("./aiCredits.service");
const creditNotices = require("./aiCreditNotices.service");
const aiReplyService = require("./aiReplyService");
const { retrieve } = require("./knowledge/retrieve");
const { tokenize } = require("./knowledge/tokenize");
const inlet = require("./inlet.service");

// inlet flag that can switch AI replies off without a redeploy. Fails open: a missing
// flag, an unconfigured inlet or an inlet outage leave AI on. AI_REPLY_ENABLED=false
// still overrides everything.
const AI_FLAG = "ai-auto-reply";

const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
const cfg = () => ({
  enabled: process.env.AI_REPLY_ENABLED !== "false",
  maxReplies: num(process.env.AI_MAX_REPLIES_PER_CONVERSATION, 6),
  minIntervalMs: process.env.AI_MIN_INTERVAL_MS === "0" ? 0 : num(process.env.AI_MIN_INTERVAL_MS, 3000),
  timeoutMs: num(process.env.AI_TIMEOUT_MS, 20000),
});

// A visitor asking for a person should get the human-handoff message, not a model's attempt to be helpful.
// Deterministic (no model call, no credit), so it doesn't depend on which model is installed.
const HUMAN_REQUEST = /\b(real|live|actual)\s+(person|human|agent|someone)\b|\b(speak|talk|chat|connect|transfer|escalate)\b[^.?!]{0,40}\b(person|human|agent|representative|manager|staff|someone|owner)\b|\b(human|person|agent|representative)\s+(please|now)\b|\bcustomer (service|care|support) (agent|rep)/i;
const wantsHuman = (text) => HUMAN_REQUEST.test(String(text || ""));

const agentOnline = (tenantId) => Agent.exists({ tenantId, isOnline: true, status: "active" });

const postAiMessage = async ({ io, convo, tenantId, content, kind, usage = null }) => {
  const msg = await Message.create({
    conversationId: convo._id, tenantId, senderId: "ai", senderType: "agent", type: "text",
    content, isRead: false, isAi: true, aiKind: kind, ...(usage ? { aiUsage: usage } : {}),
  });
  await Conversation.findByIdAndUpdate(convo._id, { $inc: { unreadByVisitor: 1 }, updatedAt: new Date() });
  // One chained emit (Socket.IO dedupes recipients across rooms) — see audit F-01.
  io.to(conversationRoom(String(convo._id))).to(tenantRoom(String(tenantId))).emit("message:new", {
    message: {
      _id: msg._id, conversationId: convo._id, tenantId, senderId: "ai", senderType: "agent", type: "text",
      content, attachments: [], isRead: false, isAi: true, aiKind: kind, createdAt: msg.createdAt, updatedAt: msg.createdAt,
    },
    conversationId: convo._id,
    isAi: true,
  });
  return msg;
};

const typing = (io, convoId, isTyping) =>
  io.to(conversationRoom(String(convoId))).emit("agent:typing", { conversationId: convoId, agentId: "ai", isTyping });

const maybeReply = async ({ io, property, conversationId, content }) => {
  const c = cfg();
  let lockHeld = false;
  let reservation = null;
  const tenantId = property.tenantId;
  try {
    // ── free gates ──────────────────────────────────────────────────────────
    if (!c.enabled || !aiReplyService.isConfigured()) return { handled: false, reason: "disabled" };
    if (!inlet.isFlagEnabled(AI_FLAG, { stableUserId: tenantId, fallback: true })) return { handled: false, reason: "disabled" };
    // Re-read the property: the caller's copy may be stale, and the switch must be honoured immediately.
    const fresh = await Property.findById(property._id).select("name tenantId settings.aiAutoReply isActive");
    if (!fresh?.isActive || !fresh.settings?.aiAutoReply?.enabled) return { handled: false, reason: "property_off" };
    if ((await getEffectivePlan(tenantId)) !== "pro") return { handled: false, reason: "not_pro" };

    const convo = await Conversation.findById(conversationId);
    if (!convo || convo.status === "closed") return { handled: false, reason: "closed" };
    if (await agentOnline(tenantId)) return { handled: false, reason: "agent_online" };

    // One AI run per conversation at a time (atomic lock; expires so a crash can't wedge it).
    const now = new Date();
    const locked = await Conversation.findOneAndUpdate(
      { _id: convo._id, $or: [{ aiLockUntil: null }, { aiLockUntil: { $lt: now } }] },
      { $set: { aiLockUntil: new Date(now.getTime() + c.timeoutMs + 5000) } }
    );
    if (!locked) return { handled: false, reason: "busy" };
    lockHeld = true;

    const aiMsgs = await Message.find({ conversationId: convo._id, isAi: true }).sort({ createdAt: -1 }).select("aiKind createdAt").lean();
    const answers = aiMsgs.filter((m) => m.aiKind === "answer").length;
    const hadFallback = aiMsgs.some((m) => m.aiKind === "fallback");
    if (answers >= c.maxReplies) return { handled: false, reason: "cap" };
    if (aiMsgs[0] && now.getTime() - new Date(aiMsgs[0].createdAt).getTime() < c.minIntervalMs) return { handled: false, reason: "cooldown" };

    // ── retrieval (free) ────────────────────────────────────────────────────
    const recent = await Message.find({ conversationId: convo._id }).sort({ createdAt: -1 }).limit(8).select("senderType content isAi").lean();
    const history = recent.reverse().map((m) => ({ role: m.senderType === "visitor" ? "visitor" : "assistant", content: m.content }));
    const priorVisitor = [...recent].reverse().filter((m) => m.senderType === "visitor").slice(1)[0];
    // A short follow-up ("and on Sunday?") is searched together with the previous question.
    const query = tokenize(content).length < 3 && priorVisitor ? `${priorVisitor.content} ${content}` : content;
    const excerpts = await retrieve(property._id, query, { k: 4 });

    const fallback = async () => {
      if (hadFallback) return { handled: false, reason: "fallback_already_sent" }; // say it once, then stay quiet
      await postAiMessage({ io, convo, tenantId, content: fresh.settings.aiAutoReply.fallbackMessage, kind: "fallback" });
      return { handled: true, kind: "fallback" };
    };
    if (!excerpts.length || wantsHuman(content)) return fallback();

    // ── reserve a credit, call the model ────────────────────────────────────
    reservation = await credits.reserve(tenantId, { ref: String(convo._id) });
    if (!reservation.ok) {
      reservation = null;
      creditNotices.notify(tenantId, 0); // fire and forget; never throws
      return { handled: false, reason: "no_credits" };
    }
    creditNotices.notify(tenantId, reservation.balance);

    typing(io, convo._id, true);
    let out;
    try {
      out = await aiReplyService.generate({
        businessName: fresh.name, excerpts, history: history.slice(0, -1), message: content, timeoutMs: c.timeoutMs,
      });
    } finally {
      typing(io, convo._id, false);
    }

    if (out.noAnswer) {
      // The model couldn't answer from the excerpts: the visitor gets the fallback and we absorb the cost.
      await credits.refund(tenantId, reservation.reservationId, { note: "model could not answer" });
      reservation = null;
      return fallback();
    }

    // ── handoff re-check: a human may have arrived while the model was thinking ─
    const after = await Conversation.findById(convo._id).select("status");
    if (after?.status === "closed" || (await agentOnline(tenantId))) {
      await credits.refund(tenantId, reservation.reservationId, { note: "agent arrived; reply discarded" });
      reservation = null;
      return { handled: false, reason: "handoff" };
    }

    await postAiMessage({ io, convo, tenantId, content: out.text, kind: "answer", usage: out.usage || null });
    reservation = null; // consumed
    return { handled: true, kind: "answer" };
  } catch (err) {
    console.error("ai reply failed:", err.message);
    if (reservation) {
      try { await credits.refund(tenantId, reservation.reservationId, { note: `error: ${String(err.message).slice(0, 100)}` }); }
      catch (e) { console.error("ai credit refund failed:", e.message); }
    }
    return { handled: false, reason: "error" };
  } finally {
    if (lockHeld) await Conversation.updateOne({ _id: conversationId }, { $set: { aiLockUntil: null } }).catch(() => {});
  }
};

module.exports = { maybeReply };
