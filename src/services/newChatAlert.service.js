/**
 * The "New chat" alert (email + push to offline agents), with a hold.
 *
 * When a visitor writes and nobody is online, the alert used to go out at once, even if the AI
 * then answered and nobody was needed. Now, if the AI WILL attempt a reply (aiReply.willAttempt),
 * the alert is HELD on the conversation (pendingAlertAt) and decided by the AI's outcome:
 *   - AI answered, no hand-back  -> drop the hold, send nothing (dropHeld)
 *   - AI handed back / failed / no usable reply / did not answer -> send it once (release, or
 *     handBack's own single notification, which claims the hold first)
 *   - nothing settled within HOLD_ALERT_MAX_MS -> send it anyway (timer + sweeper)
 *   - a person replies, assigns, closes, or an agent comes online -> drop the hold (cancel*)
 * Every send goes through ONE atomic claim on pendingAlertAt (findOneAndUpdate), so concurrent
 * paths, timers and several API instances send at most once. If an alert already went out and the
 * AI then answers, clearIfAlerted sends ONE silent push that removes it (contract:
 * docs/notifications/CLEAR_ALERT_CONTRACT.md).
 *
 * Switch off without a deploy: HOLD_NEW_CHAT_ALERT=false (alerts go out immediately as before).
 */
const Conversation = require("../models/Conversation");
const Agent = require("../models/Agent");
const Property = require("../models/Property");
const Visitor = require("../models/Visitor");
const emailService = require("./email.service");
const fcmService = require("./fcm.service");
const notificationBadge = require("./notificationBadge.service");

const holdEnabled = () => String(process.env.HOLD_NEW_CHAT_ALERT ?? "true").toLowerCase() !== "false";
const holdMaxMs = () => {
  const n = Number(process.env.HOLD_ALERT_MAX_MS);
  return Number.isFinite(n) && n > 0 ? n : 45000;
};
const sweepEveryMs = () => {
  const n = Number(process.env.HOLD_ALERT_SWEEP_MS);
  return Number.isFinite(n) && n > 0 ? n : 15000;
};

/**
 * Email + push the offline agents of a tenant. Same content and gating as the original inline code
 * in visitor.handler. `offlineAgents` may be passed (already loaded); otherwise they are loaded.
 * Records newChatAlertSentAt so a later AI answer can clear it. Returns true if agents existed.
 */
const sendNow = async ({ tenantId, conversationId, propertyName, subject, preview, visitorMetadata, offlineAgents }) => {
  const agents = offlineAgents || await Agent.find({ tenantId, status: "active", isOnline: false }).select("email fcmTokens").lean();
  if (!agents.length) return false;
  await Conversation.updateOne({ _id: conversationId }, { $set: { newChatAlertSentAt: new Date(), newChatAlertClearedAt: null } }).catch(() => {});

  if (await require("./emailVerification.service").notificationsAllowed(tenantId)) emailService.sendNewConversationNotification(
    agents.map((a) => a.email),
    propertyName,
    subject || String(preview || "").substring(0, 80),
    visitorMetadata,
    String(conversationId)
  );

  // Flatten all FCM tokens from all offline agents into one multicast call
  const fcmAgents = agents
    .filter((a) => a.fcmTokens?.length > 0)
    .map((a) => ({ fcmToken: a.fcmTokens[a.fcmTokens.length - 1].token })); // most recent device
  if (fcmAgents.length > 0) {
    const badgeCount = await notificationBadge.getBadgeCount(tenantId);
    fcmService.sendNewConversationPush(fcmAgents, propertyName, String(preview || ""), String(conversationId), badgeCount);
  }
  return true;
};

// ── the hold ─────────────────────────────────────────────────────────────────

const timers = new Map(); // conversationId -> Timeout (this process only; the DB is the source of truth)

const disarm = (id) => {
  const t = timers.get(String(id));
  if (t) { clearTimeout(t); timers.delete(String(id)); }
};
const arm = (id, inMs) => {
  disarm(id);
  const t = setTimeout(() => {
    timers.delete(String(id));
    release(id, "timeout").catch((e) => console.error("held alert timer failed:", e.message));
  }, Math.max(0, inMs));
  t.unref?.();
  timers.set(String(id), t);
};

/** Hold the alert for this conversation. Returns true when held (caller must not send). */
const hold = async (conversationId, { preview = "", kind = "new_chat" } = {}) => {
  try {
    await Conversation.updateOne(
      { _id: conversationId },
      { $set: { pendingAlertAt: new Date(), pendingAlertKind: kind, pendingAlertPreview: String(preview).substring(0, 80) } }
    );
    arm(conversationId, holdMaxMs());
    return true;
  } catch (e) {
    console.error("hold new-chat alert failed, sending now:", e.message);
    return false;
  }
};

/** Atomically take the right to act on the held alert. Returns the conversation (before) or null. */
const claim = async (conversationId) => {
  const c = await Conversation.findOneAndUpdate(
    { _id: conversationId, pendingAlertAt: { $ne: null } },
    { $set: { pendingAlertAt: null, pendingAlertKind: null, pendingAlertPreview: null } },
    { returnDocument: "before" }
  ).lean();
  if (c) disarm(conversationId);
  return c;
};

/** handBack's claim: true when this caller now owns the (single) notification for the held alert. */
const claimHeld = async (conversationId) => !!(await claim(conversationId));

/** Drop the hold, send nothing. True if a hold existed. */
const dropHeld = async (conversationId) => !!(await claim(conversationId));

/**
 * Send the held alert now (timer, sweeper, or the AI did not answer). Exactly once: only the caller
 * that wins the claim sends. If an agent is online by now, nobody needs an email: drop it instead.
 */
const release = async (conversationId, _why = "") => {
  const c = await claim(conversationId);
  if (!c) return false;
  if (c.status === "closed") return false;
  if (await Agent.exists({ tenantId: c.tenantId, isOnline: true, status: "active" })) return false;
  const [property, visitor] = await Promise.all([
    Property.findById(c.propertyId).select("name").lean(),
    Visitor.findById(c.visitorId).select("metadata").lean(),
  ]);
  return sendNow({
    tenantId: c.tenantId, conversationId: c._id, propertyName: property?.name || "your site",
    subject: c.subject, preview: c.pendingAlertPreview || c.subject || "", visitorMetadata: visitor?.metadata,
  });
};

/** A person acted on the chat / an agent came online: they know, drop the hold. */
const cancelForConversation = (conversationId) =>
  dropHeld(conversationId).catch((e) => { console.error("cancel held alert failed:", e.message); return false; });

const cancelForTenant = async (tenantId) => {
  try {
    const held = await Conversation.find({ tenantId, pendingAlertAt: { $ne: null } }).select("_id").lean();
    for (const h of held) await dropHeld(h._id);
  } catch (e) {
    console.error("cancel held alerts failed:", e.message);
  }
};

/**
 * Release every hold older than HOLD_ALERT_MAX_MS, and arm timers for the younger ones. Runs on
 * boot and periodically; safe on several instances (the claim decides who sends).
 */
const sweep = async () => {
  const max = holdMaxMs();
  const pending = await Conversation.find({ pendingAlertAt: { $ne: null } }).select("_id pendingAlertAt").lean();
  let sent = 0;
  for (const p of pending) {
    const age = Date.now() - new Date(p.pendingAlertAt).getTime();
    if (age >= max) { if (await release(p._id, "sweep")) sent++; }
    else if (!timers.has(String(p._id))) arm(p._id, max - age);
  }
  return sent;
};

let sweeper = null;
const start = () => {
  if (sweeper) return;
  sweep().catch((e) => console.error("held alert boot sweep failed:", e.message));
  sweeper = setInterval(() => sweep().catch((e) => console.error("held alert sweep failed:", e.message)), sweepEveryMs());
  sweeper.unref?.();
};
const stop = () => {
  if (sweeper) { clearInterval(sweeper); sweeper = null; }
  for (const id of [...timers.keys()]) disarm(id);
};

// ── the clear (b) ────────────────────────────────────────────────────────────

/**
 * The AI answered this chat without handing it back. If a New chat alert already went out for it
 * (and was not cleared), send ONE silent clear push to the active agents' latest devices.
 * Never when the chat needs a person (handed back, assigned, closed).
 */
const clearIfAlerted = async (conversationId, reason = "ai_answered") => {
  const c = await Conversation.findOneAndUpdate(
    {
      _id: conversationId,
      newChatAlertSentAt: { $ne: null },
      newChatAlertClearedAt: null,
      pendingAlertAt: null,
      status: { $in: ["pending", "open"] },
      assignedAgentId: null,
      aiHandoffAt: null,
    },
    { $set: { newChatAlertClearedAt: new Date() } },
    { returnDocument: "after" }
  ).select("tenantId").lean();
  if (!c) return false;
  const agents = await Agent.find({ tenantId: c.tenantId, status: "active" }).select("fcmTokens").lean();
  const fcmAgents = agents.filter((a) => a.fcmTokens?.length).map((a) => ({ fcmToken: a.fcmTokens[a.fcmTokens.length - 1].token }));
  if (!fcmAgents.length) return false;
  const badge = await notificationBadge.getBadgeCount(c.tenantId, { excludeConversationId: conversationId });
  fcmService.sendClearChatAlertPush(fcmAgents, String(conversationId), badge, reason);
  return true;
};

module.exports = {
  holdEnabled, holdMaxMs, sendNow, hold, release, claimHeld, dropHeld,
  cancelForConversation, cancelForTenant, sweep, start, stop, clearIfAlerted,
};
