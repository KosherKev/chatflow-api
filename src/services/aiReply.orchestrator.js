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
const helply = require("./helply.service");
const Visitor = require("../models/Visitor");
const emailService = require("./email.service");
const fcmService = require("./fcm.service");
const notificationBadge = require("./notificationBadge.service");
const newChatAlert = require("./newChatAlert.service");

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

// A message that is only a greeting ("hello", "hey there", "good morning, how are you?") has no topic to search for,
// so retrieval would find nothing and the visitor would get the "I couldn't find that" fallback. Greet back instead:
// deterministic, no model call, no credit. Any extra word ("hello, what are your hours") makes it a real question.
const GREETING_HEAD = new Set(["hi", "hii", "hiya", "hello", "hullo", "hey", "heya", "hallo", "hola", "howdy", "yo", "greetings", "akwaaba", "morning", "afternoon", "evening", "day"]);
const GREETING_FILLER = new Set(["good", "there", "team", "all", "everyone", "again", "how", "are", "you", "u", "doing", "today", "is", "it", "going", "whats", "what", "s", "up", "sup", "dear", "sir", "madam", "madame"]);
const isGreeting = (text) => {
  const words = String(text || "").toLowerCase().split(/[^\p{L}]+/u).filter(Boolean);
  return words.length > 0 && words.length <= 7 && words.some((w) => GREETING_HEAD.has(w)) && words.every((w) => GREETING_HEAD.has(w) || GREETING_FILLER.has(w));
};
// Deliberately NOT the property's offline welcome ("an agent will be with you shortly"): the AI is the one replying.
const greetingFor = (name) => (name ? `Hi there! Welcome to ${String(name).slice(0, 80)}. How can I help you today?` : "Hi there! How can I help you today?");

// Helply's documented reasons for answering with no reply. Anything else without text or a
// needs-a-person flag is a failed AI reply and must go to a person (see helplyReply).
const KNOWN_SUPPRESS = new Set(["agent_online", "human_taken_over", "ai_paused", "cap_reached", "outside_hours", "needs_human"]);

// Per-conversation limits, shared by maybeReply (both paths) and willAttempt so they cannot drift.
// Returns "handed_off" (Helply only), "cap", "cooldown" or null. `aiMsgs` are the chat's AI messages, newest first.
const limitReason = ({ convo, c, aiMode, helply = false, aiMsgs, now = Date.now() }) => {
  if (aiMode) return null;
  if (helply && convo.aiHandoffAt) return "handed_off";
  if (aiMsgs.filter((m) => m.aiKind === "answer").length >= c.maxReplies) return "cap";
  if (aiMsgs[0] && now - new Date(aiMsgs[0].createdAt).getTime() < c.minIntervalMs) return "cooldown";
  return null;
};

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

// The widget hides the typing bar after ~4 s without another agent:typing, and an AI call can take
// 10-20 s, so re-emit `true` every 3 s while it runs and always finish with `false` (even on error).
const withTyping = async (io, convoId, fn) => {
  typing(io, convoId, true);
  const timer = setInterval(() => typing(io, convoId, true), num(process.env.AI_TYPING_KEEPALIVE_MS, 3000));
  timer.unref?.();
  try {
    return await fn();
  } finally {
    clearInterval(timer);
    typing(io, convoId, false);
  }
};

// Should a finished AI reply be thrown away? Only when it would land on top of a person or a closed
// chat: the conversation was closed, a person was assigned, the AI agent's chat was handed to people,
// or a person wrote after the visitor's last message. An agent merely being online is not enough:
// replies take 10-20 s, so that would drop most of them whenever anyone opens the app.
// `before` is the conversation as it was when the AI run started.
const humanTookOver = async (before, convoId) => {
  const after = await Conversation.findById(convoId).select("status assignedAgentId aiHandled").lean();
  if (!after || after.status === "closed") return true;
  if (after.assignedAgentId && String(after.assignedAgentId) !== String(before.assignedAgentId || "")) return true;
  if (before.aiHandled && !after.aiHandled) return true;
  const lastVisitor = await Message.findOne({ conversationId: convoId, senderType: "visitor" }).sort({ createdAt: -1 }).select("createdAt").lean();
  if (!lastVisitor) return false;
  return !!(await Message.exists({ conversationId: convoId, senderType: "agent", isAi: { $ne: true }, createdAt: { $gt: lastVisitor.createdAt } }));
};

// ── Helply path ──────────────────────────────────────────────────────────────
// Helply is the AI; ChatFlow keeps its gates, credits and inbox. Every visitor message is
// relayed (even with an agent online, so Helply's transcript is complete); Helply stays silent then.
const helplyReply = async ({ io, fresh, link, convo, content, c, online, aiMode = false }) => {
  const tenantId = fresh.tenantId;
  const visitor = await Visitor.findById(convo.visitorId).select("visitorId +identityToken");
  const payload = {
    externalConversationId: String(convo._id),
    externalVisitorId: visitor?.visitorId || String(convo.visitorId),
    message: String(content).slice(0, 1000),
    agentOnline: !!online,
    ...(visitor?.identityToken ? { identityToken: visitor.identityToken } : {}),
  };

  if (online) {
    // Record only: no credit, no waiting.
    helply.relayMessage(link, payload).then((r) => {
      if (!r.ok) console.warn(`helply record failed: ${r.status || r.error}`);
    });
    return { handled: false, reason: "agent_online" };
  }

  // Already handed to a person (until one replies, assigns or the chat is closed): record the message
  // for Helply's transcript but do not call the AI again, spend a credit or notify anyone.
  const aiMsgs = await Message.find({ conversationId: convo._id, isAi: true }).sort({ createdAt: -1 }).select("aiKind createdAt").lean();
  const hadFallback = aiMsgs.some((m) => m.aiKind === "fallback");
  const limited = limitReason({ convo, c, aiMode, helply: true, aiMsgs });
  if (limited === "handed_off" || limited === "cap") {
    helply.relayMessage(link, { ...payload, agentOnline: true }).catch(() => {});
    return { handled: false, reason: limited };
  }
  if (limited === "cooldown") return { handled: false, reason: "cooldown" };

  const reservation = await credits.reserve(tenantId, { ref: String(convo._id) });
  if (!reservation.ok) {
    creditNotices.notify(tenantId, 0);
    await handBack(io, convo, tenantId, { content, reason: "no_credits" });
    return { handled: false, reason: "no_credits" };
  }
  creditNotices.notify(tenantId, reservation.balance);
  const refund = (note) => credits.refund(tenantId, reservation.reservationId, { note }).catch((e) => console.error("ai credit refund failed:", e.message));

  const sendFallback = async (text) => {
    if (hadFallback) return { handled: false, reason: "fallback_already_sent" };
    await postAiMessage({ io, convo, tenantId, content: text || fresh.settings.aiAutoReply.fallbackMessage, kind: "fallback" });
    return { handled: true, kind: "fallback" };
  };

  let settled = false; // true once the credit is consumed (answer posted) or already refunded
  try {
  const r = await withTyping(io, convo._id, () => helply.relayMessage(link, payload));

  if (!r.ok) {
    await refund(`helply error: ${r.status || r.error}`);
    settled = true;
    if (r.status === 401) {
      // Wrong or rotated key: switch Helply off for this property so the built-in path / humans take over.
      await Property.updateOne({ _id: fresh._id }, { $set: { "settings.helply.enabled": false } });
      console.error(`helply relay key rejected for property ${fresh._id}; Helply disabled`);
    }
    // Never lose the visitor's message: show Helply's fallback text if reachable, else ours, and mark for a human.
    let text = null;
    if (r.status !== 401 && r.status !== 0) text = (await helply.getConfig(link)).data?.fallbackMessage || null;
    const res = await sendFallback(text);
    await handBack(io, convo, tenantId, { content, reason: "helply_error" });
    return res;
  }

  const d = r.data || {};
  if (d.ticketId) await Conversation.updateOne({ _id: convo._id }, { $set: { helplyTicketId: String(d.ticketId).slice(0, 100) } });

  // A person may have taken the chat while Helply was thinking.
  if (await humanTookOver(convo, convo._id)) {
    await refund("person took over; reply discarded");
    settled = true;
    return { handled: false, reason: "handoff" };
  }

  const rawText = typeof d.reply?.text === "string" ? d.reply.text.trim() : "";
  const text = rawText ? rawText.slice(0, 1000) : null;
  if (!text) {
    await refund(d.suppressed ? `suppressed: ${String(d.suppressed).slice(0, 40)}` : "no reply");
    settled = true;
    if (d.needsHuman) await handBack(io, convo, tenantId, { content, reason: "needs_human" });
    else if (!KNOWN_SUPPRESS.has(d.suppressed)) {
      // No reply, no needs-a-person flag, no documented reason: a failed AI reply. The visitor would
      // otherwise hear nothing and no agent would know. Same hand-back as every other failure.
      await handBack(io, convo, tenantId, { content, reason: "no_usable_reply" });
    }
    return { handled: false, reason: d.suppressed || "no_reply" };
  }

  await postAiMessage({ io, convo, tenantId, content: text, kind: "answer" });
  settled = true;
  if (d.needsHuman) await handBack(io, convo, tenantId, { content, reason: "needs_human" });
  return { handled: true, kind: "answer" };
  } catch (err) {
    // Anything thrown after the credit was reserved (DB error, failed emit): never leave the visitor
    // unanswered and the credit stuck. Refund (unless already settled) and hand back once.
    console.error("helply reply failed:", err.message);
    if (!settled) await refund(`error: ${String(err.message).slice(0, 100)}`);
    await handBack(io, convo, tenantId, { content, reason: "ai_error" }).catch(() => {});
    return { handled: false, reason: "error" };
  }
};

// The AI could not (or will not) answer: give the chat to people and notify them, once.
// Single entry point for EVERY AI -> person handoff (AI agent mode or not). The claim is one
// atomic update: it succeeds while the AI agent still holds the chat (aiHandled) or no handoff
// has been announced yet (aiHandoffAt null; cleared when a person replies/assigns, the chat is
// closed or the AI agent is assigned again). Concurrent or repeated calls notify exactly once.
// Deliberately separate from the new-message cooldown (lastAgentNotifiedAt), which must not hide it.
const handBack = async (io, convo, tenantId, { content = "", reason = "" } = {}) => {
  const flipped = await Conversation.findOneAndUpdate(
    { _id: convo._id, status: { $ne: "closed" }, $or: [{ aiHandled: true }, { aiHandoffAt: null }] },
    { $set: { aiHandled: false, aiAnsweredAt: null, status: "pending", aiHandoffAt: new Date() } },
    { returnDocument: "after" }
  );
  if (!flipped) return;
  io.to(tenantRoom(String(tenantId))).emit("conversation:updated", {
    conversationId: convo._id, status: "pending", aiHandled: false, needsHuman: true, reason,
  });
  // This very visitor message already emailed/pushed the offline agents as a "New chat" (the
  // socket handler flags it). They were told a minute ago; do not send a second pair.
  if (convo.agentsNotifiedByThisMessage) return;
  // The New chat alert for this message was HELD (newChatAlert.service): this hand-back is the one
  // notification. Claim the hold; if someone else already took it (timer sent it, or a person
  // cancelled it) there is nothing to send. Never a second pair.
  if (convo.alertHeld && !(await newChatAlert.claimHeld(convo._id))) return;
  try {
    const [agents, property, visitor] = await Promise.all([
      Agent.find({ tenantId, status: "active" }).select("email fcmTokens").lean(),
      Property.findById(convo.propertyId).select("name").lean(),
      Visitor.findById(convo.visitorId).select("metadata").lean(),
    ]);
    const name = property?.name || "your site";
    const preview = String(content || convo.subject || "A visitor needs a person").slice(0, 80);
    if (agents.length) {
      if (await require("./emailVerification.service").notificationsAllowed(tenantId)) emailService.sendNewConversationNotification(
        agents.map((a) => a.email), name, `AI agent handed this back: ${preview}`, visitor?.metadata || {}, String(convo._id)
      );
      const fcmAgents = agents.filter((a) => a.fcmTokens?.length).map((a) => ({ fcmToken: a.fcmTokens[a.fcmTokens.length - 1].token }));
      if (fcmAgents.length) {
        fcmService.sendAiHandoffPush(fcmAgents, name, preview, String(convo._id), await notificationBadge.getBadgeCount(tenantId));
      }
    }
  } catch (e) {
    console.error("handBack notify failed:", e.message);
  }
};

// Right after the AI agent is assigned: answer what the visitor is still waiting on
// (every visitor message since the last human/AI reply, as one question).
const answerPending = async ({ io, conversationId }) => {
  const convo = await Conversation.findById(conversationId);
  if (!convo || !convo.aiHandled || convo.status === "closed") return { handled: false, reason: "not_ai" };
  const recent = await Message.find({ conversationId }).sort({ createdAt: -1 }).limit(40).select("senderType content deletedAt").lean();
  const waiting = [];
  for (const m of recent) {
    if (m.senderType !== "visitor") break;
    if (!m.deletedAt && m.content) waiting.unshift(m.content);
  }
  if (!waiting.length) return { handled: false, reason: "nothing_pending" };
  const property = await Property.findById(convo.propertyId);
  if (!property) return { handled: false, reason: "no_property" };
  return maybeReply({ io, property, conversationId, content: waiting.join("\n"), agentOnline: false });
};

// The free gates, in order, shared by maybeReply and willAttempt. `ok: false` carries the reason
// maybeReply returns; `ok: true` carries what the rest of the run needs.
const gateCheck = async ({ property, conversationId, online }) => {
  const c = cfg();
  const tenantId = property.tenantId;
  if (!c.enabled) return { ok: false, reason: "disabled" };
  if (!inlet.isFlagEnabled(AI_FLAG, { stableUserId: tenantId, fallback: true })) return { ok: false, reason: "disabled" };
  // Re-read the property: the caller's copy may be stale, and the switch must be honoured immediately.
  const fresh = await Property.findById(property._id).select("name tenantId settings.aiAutoReply settings.helply.enabled settings.helply.baseUrl +settings.helply.relayKeyEnc isActive");
  const convoPre = await Conversation.findById(conversationId).select("aiHandled").lean();
  if (!fresh?.isActive || (!fresh.settings?.aiAutoReply?.enabled && !convoPre?.aiHandled)) return { ok: false, reason: "property_off" };
  if ((await getEffectivePlan(tenantId)) !== "pro") return { ok: false, reason: "not_pro" };

  const link = helply.linkFor(fresh);
  if (!link && !aiReplyService.isConfigured()) return { ok: false, reason: "disabled" };

  const convo = await Conversation.findById(conversationId);
  if (!convo || convo.status === "closed") return { ok: false, reason: "closed" };
  // AI agent assigned to this chat: no reply cap / cooldown / "agent online" gate,
  // whole-history context, and failures hand the chat back instead of going quiet.
  const aiMode = !!convo.aiHandled;
  const isOnline = aiMode ? false : (online ?? !!(await agentOnline(tenantId)));
  return { ok: true, c, fresh, link, convo, aiMode, isOnline };
};

/**
 * Will the AI try to answer this message? Same gates as maybeReply (gateCheck + limitReason), plus
 * the two that only show at run time: a run already in progress (lock) and no credits (a bare
 * greeting costs none). Read-only: takes no lock and no credit. Used to decide whether to HOLD the
 * New chat alert. Any doubt or error -> false, so the alert goes out immediately as it always did.
 */
const willAttempt = async ({ property, conversationId, content, agentOnline: online }) => {
  try {
    const g = await gateCheck({ property, conversationId, online });
    if (!g.ok || g.isOnline) return false;
    if (g.convo.aiLockUntil && new Date(g.convo.aiLockUntil).getTime() > Date.now()) return false;
    const aiMsgs = await Message.find({ conversationId: g.convo._id, isAi: true }).sort({ createdAt: -1 }).select("aiKind createdAt").lean();
    if (limitReason({ convo: g.convo, c: g.c, aiMode: g.aiMode, helply: !!g.link, aiMsgs })) return false;
    if (!isGreeting(content) && (await credits.getBalance(property.tenantId)) <= 0) return false;
    return true;
  } catch (e) {
    console.error("willAttempt failed:", e.message);
    return false;
  }
};

const maybeReply = async ({ io, property, conversationId, content, agentOnline: online, agentsNotified = false, alertHeld = false }) => {
  let lockHeld = false;
  let reservation = null;
  let handoffCtx = null;
  const tenantId = property.tenantId;
  try {
    // ── free gates ──────────────────────────────────────────────────────────
    const g = await gateCheck({ property, conversationId, online });
    if (!g.ok) return { handled: false, reason: g.reason };
    const { c, fresh, link, convo, aiMode, isOnline } = g;
    convo.agentsNotifiedByThisMessage = agentsNotified; // plain properties, never saved; read by handBack
    convo.alertHeld = alertHeld;

    if (link) {
      if (isOnline) return await helplyReply({ io, fresh, link, convo, content, c, online: true, aiMode });
      // One AI run per conversation at a time (atomic lock; expires so a crash can't wedge it).
      const now = new Date();
      const locked = await Conversation.findOneAndUpdate(
        { _id: convo._id, $or: [{ aiLockUntil: null }, { aiLockUntil: { $lt: now } }] },
        { $set: { aiLockUntil: new Date(now.getTime() + 40000) } }
      );
      if (!locked) return { handled: false, reason: "busy" };
      lockHeld = true;
      return await helplyReply({ io, fresh, link, convo, content, c, online: false, aiMode });
    }

    if (isOnline) return { handled: false, reason: "agent_online" };
    handoffCtx = { io, convo };

    // One AI run per conversation at a time (atomic lock; expires so a crash can't wedge it).
    const now = new Date();
    const locked = await Conversation.findOneAndUpdate(
      { _id: convo._id, $or: [{ aiLockUntil: null }, { aiLockUntil: { $lt: now } }] },
      { $set: { aiLockUntil: new Date(now.getTime() + c.timeoutMs + 5000) } }
    );
    if (!locked) return { handled: false, reason: "busy" };
    lockHeld = true;

    const aiMsgs = await Message.find({ conversationId: convo._id, isAi: true }).sort({ createdAt: -1 }).select("aiKind createdAt").lean();
    const hadFallback = aiMsgs.some((m) => m.aiKind === "fallback");
    const limited = limitReason({ convo, c, aiMode, aiMsgs, now: now.getTime() });
    if (limited) return { handled: false, reason: limited };

    // ── greeting (free): a bare "hello" gets a hello back, once per conversation ──
    if (isGreeting(content)) {
      if (aiMsgs.some((m) => m.aiKind === "greeting")) return { handled: false, reason: "greeting_already_sent" };
      await postAiMessage({ io, convo, tenantId, content: greetingFor(fresh.name), kind: "greeting" });
      return { handled: true, kind: "greeting" };
    }

    // ── retrieval (free) ────────────────────────────────────────────────────
    const recent = await Message.find({ conversationId: convo._id }).sort({ createdAt: -1 }).limit(aiMode ? 40 : 8).select("senderType content isAi").lean();
    const history = recent.reverse().map((m) => ({ role: m.senderType === "visitor" ? "visitor" : "assistant", content: m.content }));
    const priorVisitor = [...recent].reverse().filter((m) => m.senderType === "visitor").slice(1)[0];
    // A short follow-up ("and on Sunday?") is searched together with the previous question.
    const query = tokenize(content).length < 3 && priorVisitor ? `${priorVisitor.content} ${content}` : content;
    const excerpts = await retrieve(property._id, query, { k: 4 });

    const fallback = async () => {
      if (aiMode) {
        // Tell the visitor a person will follow up (once), then give the chat back and alert the team.
        if (!hadFallback && fresh.settings?.aiAutoReply?.fallbackMessage) {
          await postAiMessage({ io, convo, tenantId, content: fresh.settings.aiAutoReply.fallbackMessage, kind: "fallback" });
        }
        await handBack(io, convo, tenantId, { content, reason: wantsHuman(content) ? "visitor_asked_for_person" : "cannot_answer" });
        return { handled: true, kind: "fallback" };
      }
      if (hadFallback) {
        await handBack(io, convo, tenantId, { content, reason: wantsHuman(content) ? "visitor_asked_for_person" : "cannot_answer" });
        return { handled: false, reason: "fallback_already_sent" }; // say it once, then stay quiet
      }
      await postAiMessage({ io, convo, tenantId, content: fresh.settings.aiAutoReply.fallbackMessage, kind: "fallback" });
      await handBack(io, convo, tenantId, { content, reason: wantsHuman(content) ? "visitor_asked_for_person" : "cannot_answer" });
      return { handled: true, kind: "fallback" };
    };
    if (!excerpts.length || wantsHuman(content)) return fallback();

    // ── reserve a credit, call the model ────────────────────────────────────
    reservation = await credits.reserve(tenantId, { ref: String(convo._id) });
    if (!reservation.ok) {
      reservation = null;
      creditNotices.notify(tenantId, 0); // fire and forget; never throws
      await handBack(io, convo, tenantId, { content, reason: "no_credits" });
      return { handled: false, reason: "no_credits" };
    }
    creditNotices.notify(tenantId, reservation.balance);

    const out = await withTyping(io, convo._id, () => aiReplyService.generate({
      businessName: fresh.name, excerpts, history: history.slice(0, -1), message: content, timeoutMs: c.timeoutMs,
      ...(aiMode ? { historyMessages: 30 } : {}),
    }));

    if (out.noAnswer) {
      // The model couldn't answer from the excerpts: the visitor gets the fallback and we absorb the cost.
      await credits.refund(tenantId, reservation.reservationId, { note: "model could not answer" });
      reservation = null;
      return fallback();
    }

    // ── handoff re-check: a person may have taken the chat while the model was thinking ─
    if (await humanTookOver(convo, convo._id)) {
      await credits.refund(tenantId, reservation.reservationId, { note: "person took over; reply discarded" });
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
    // The model failed or timed out: the visitor got nothing, so a person must pick this up.
    if (handoffCtx) await handBack(handoffCtx.io, handoffCtx.convo, tenantId, { content, reason: "ai_error" }).catch(() => {});
    return { handled: false, reason: "error" };
  } finally {
    if (lockHeld) await Conversation.updateOne({ _id: conversationId }, { $set: { aiLockUntil: null } }).catch(() => {});
  }
};

module.exports = { maybeReply, answerPending, isGreeting, willAttempt };
