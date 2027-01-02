/**
 * FCM Service — Firebase Cloud Messaging
 *
 * Wraps Firebase Admin SDK for sending push notifications to agents.
 * Fire-and-forget: callers never need to await or catch errors.
 *
 * Environment variables required:
 *   FIREBASE_PROJECT_ID
 *   FIREBASE_CLIENT_EMAIL
 *   FIREBASE_PRIVATE_KEY   (the full PEM key, newlines as \n)
 *
 * OR set GOOGLE_APPLICATION_CREDENTIALS to the path of a service account JSON file.
 *
 * If no Firebase credentials are configured, all calls are no-ops (graceful degradation).
 */

const admin = require("firebase-admin");

// ── Initialise app (once) ─────────────────────────────────────────────────────

let app = null;

const _init = () => {
  if (app) return app;

  const {
    FIREBASE_PROJECT_ID,
    FIREBASE_CLIENT_EMAIL,
    FIREBASE_PRIVATE_KEY,
    GOOGLE_APPLICATION_CREDENTIALS,
  } = process.env;

  // If credentials are not configured, skip initialisation
  if (!FIREBASE_PROJECT_ID && !GOOGLE_APPLICATION_CREDENTIALS) {
    console.warn("[FCM] No Firebase credentials configured. Push notifications disabled.");
    return null;
  }

  try {
    if (GOOGLE_APPLICATION_CREDENTIALS) {
      // Service account JSON file path
      app = admin.initializeApp({
        credential: admin.credential.applicationDefault(),
      });
    } else {
      // Inline credentials via environment variables
      app = admin.initializeApp({
        credential: admin.credential.cert({
          projectId:   FIREBASE_PROJECT_ID,
          clientEmail: FIREBASE_CLIENT_EMAIL,
          // Replace escaped \n with real newlines (common in .env files)
          privateKey:  FIREBASE_PRIVATE_KEY?.replace(/\\n/g, "\n"),
        }),
      });
    }
    console.log("[FCM] Firebase Admin SDK initialised.");
  } catch (err) {
    console.error("[FCM] Firebase initialisation failed:", err.message);
    app = null;
  }

  return app;
};

// Initialise on module load
_init();

// ── Stable per-conversation identifier ────────────────────────────────────────
// Every alert push for a conversation carries the SAME tag (Android notification.tag) and thread id
// (iOS aps.thread-id), derived from the conversation id, so the silent "clear" push (and the app)
// can find and remove it. Contract: docs/notifications/CLEAR_ALERT_CONTRACT.md.
const chatTag = (conversationId) => `chat_${conversationId}`;
const tagFields = (data) => {
  const id = data && data.conversationId;
  return id ? { tag: chatTag(id), threadId: chatTag(id) } : {};
};

// ── Internal send helper ──────────────────────────────────────────────────────

/**
 * Send a push notification to a single FCM token.
 * Returns { ok: true, messageId } or { ok: false, error }.
 */
const _send = async (token, notification, data = {}, badge = undefined) => {
  if (!app) return { ok: false, error: "FCM not initialised" };
  if (!token) return { ok: false, error: "No FCM token provided" };

  try {
    const messageId = await admin.messaging(app).send({
      token,
      notification: {
        title: notification.title,
        body:  notification.body,
      },
      data: Object.fromEntries(
        // FCM data values must all be strings
        Object.entries(data).map(([k, v]) => [k, String(v)])
      ),
      android: {
        priority: "high",
        notification: {
          sound: "default",
          channelId: "chatflow_messages",
          ...(tagFields(data).tag ? { tag: tagFields(data).tag } : {}),
          ...(badge !== undefined ? { notificationCount: badge } : {}),
        },
      },
      apns: {
        payload: {
          aps: {
            sound: "default",
            ...(tagFields(data).threadId ? { threadId: tagFields(data).threadId } : {}),
            ...(badge !== undefined ? { badge } : {}),
          },
        },
      },
    });

    return { ok: true, messageId };
  } catch (err) {
    // Token invalid/unregistered — caller should handle cleanup if needed
    const isInvalidToken =
      err.code === "messaging/invalid-registration-token" ||
      err.code === "messaging/registration-token-not-registered";

    console.error(`[FCM] Send failed (${err.code}):`, err.message);
    return { ok: false, error: err.message, invalidToken: isInvalidToken };
  }
};

/**
 * Send to multiple FCM tokens at once.
 * Returns array of results in the same order as tokens[].
 */
const _sendMulticast = async (tokens, notification, data = {}, badge = undefined) => {
  if (!app) return [];
  const validTokens = tokens.filter(Boolean);
  if (validTokens.length === 0) return [];

  try {
    const response = await admin.messaging(app).sendEachForMulticast({
      tokens: validTokens,
      notification: {
        title: notification.title,
        body:  notification.body,
      },
      data: Object.fromEntries(
        Object.entries(data).map(([k, v]) => [k, String(v)])
      ),
      android: {
        priority: "high",
        notification: {
          sound: "default",
          channelId: "chatflow_messages",
          ...(tagFields(data).tag ? { tag: tagFields(data).tag } : {}),
          ...(badge !== undefined ? { notificationCount: badge } : {}),
        },
      },
      apns: {
        payload: { aps: { sound: "default", ...(tagFields(data).threadId ? { threadId: tagFields(data).threadId } : {}), ...(badge !== undefined ? { badge } : {}) } },
      },
    });

    return response.responses.map((r, i) => ({
      token: validTokens[i],
      ok: r.success,
      messageId: r.messageId,
      error: r.error?.message,
      invalidToken:
        r.error?.code === "messaging/invalid-registration-token" ||
        r.error?.code === "messaging/registration-token-not-registered",
    }));
  } catch (err) {
    console.error("[FCM] Multicast failed:", err.message);
    return [];
  }
};

/**
 * Silent multicast: a data-only message (no notification block) that wakes the app in the
 * background. Builds the exact message; exported via sendClearChatAlertPush.
 */
const buildClearMessage = (conversationId, badge, reason) => ({
  data: {
    type: "clear_chat_alert",
    conversationId: String(conversationId),
    reason: String(reason || "ai_answered"),
    tag: chatTag(conversationId),
    ...(badge !== undefined ? { badge: String(badge) } : {}),
  },
  android: { priority: "high", ttl: 3600 * 1000 },
  apns: {
    headers: { "apns-priority": "5", "apns-push-type": "background" },
    payload: { aps: { contentAvailable: true, ...(badge !== undefined ? { badge } : {}) } },
  },
});

// ── Public API ─────────────────────────────────────────────────────────────────

/**
 * Silent "clear" push: the AI answered a chat whose New chat alert already went out, so remove
 * that notification and correct the badge. Data-only; never shows anything itself.
 * @param {Array<{fcmToken: string}>} agents
 * @param {string} conversationId
 * @param {number} [badgeCount] the agents' current needs-attention count (notificationBadge logic)
 * @param {string} [reason]
 */
const sendClearChatAlertPush = async (agents, conversationId, badgeCount, reason = "ai_answered") => {
  const tokens = agents.map((a) => a.fcmToken).filter(Boolean);
  if (tokens.length === 0 || !app) return;
  try {
    const response = await admin.messaging(app).sendEachForMulticast({
      tokens,
      ...buildClearMessage(conversationId, badgeCount, reason),
    });
    response.responses.forEach((r, i) => {
      if (!r.success) console.error(`[FCM] clear_chat_alert push failed for token ${tokens[i]?.slice(0, 20)}...: ${r.error?.message}`);
    });
  } catch (err) {
    console.error("[FCM] clear_chat_alert multicast failed:", err.message);
  }
};

/**
 * Notify an agent of a new conversation, or of a new message on a
 * conversation no agent has picked up yet. The badge/subject params are
 * whatever the caller most wants surfaced — a brand-new conversation passes
 * its opening message, a follow-up passes the latest message so the
 * notification never goes stale (see visitor.handler.js).
 *
 * @param {Array<{fcmToken: string, name: string}>} agents
 * @param {string} tenantName     — actually the PROPERTY name (kept as-is to avoid a churny rename)
 * @param {string} messagePreview — the text to show in the notification body
 * @param {string} conversationId
 * @param {number} [badgeCount]   — total conversations awaiting a reply, for the app icon badge
 */
const sendNewConversationPush = async (agents, tenantName, messagePreview, conversationId, badgeCount) => {
  const tokens = agents.map((a) => a.fcmToken).filter(Boolean);
  if (tokens.length === 0) return;

  const title = `New chat — ${tenantName}`;
  const body  = messagePreview.length > 80 ? messagePreview.substring(0, 77) + "..." : messagePreview;

  const results = await _sendMulticast(tokens, { title, body }, {
    type:           "new_conversation",
    conversationId: conversationId.toString(),
    tenantName,
  }, badgeCount);

  results.forEach((r) => {
    if (!r.ok) console.error(`[FCM] new_conversation push failed for token ${r.token?.slice(0, 20)}...: ${r.error}`);
  });
};

/**
 * The AI could not answer and handed the chat to people. Same deep link as a new chat
 * (data.conversationId) plus type "ai_handoff" so the app can tell them apart.
 */
const sendAiHandoffPush = async (agents, tenantName, messagePreview, conversationId, badgeCount) => {
  const tokens = agents.map((a) => a.fcmToken).filter(Boolean);
  if (tokens.length === 0) return;
  const preview = String(messagePreview || "");
  const results = await _sendMulticast(tokens, {
    title: `Needs a person — ${tenantName}`,
    body: `The AI handed this chat over: ${preview.length > 60 ? preview.substring(0, 57) + "..." : preview}`,
  }, {
    type: "ai_handoff",
    conversationId: conversationId.toString(),
    tenantName,
  }, badgeCount);
  results.forEach((r) => {
    if (!r.ok) console.error(`[FCM] ai_handoff push failed for token ${r.token?.slice(0, 20)}...: ${r.error}`);
  });
};

/**
 * Notify the assigned agent of a new visitor message.
 * Only sent if the agent is offline and has a registered FCM token.
 *
 * @param {string} fcmToken
 * @param {string} agentName
 * @param {string} visitorName    — visitor display name or "Visitor"
 * @param {string} messagePreview — truncated message content
 * @param {string} conversationId
 * @param {string} propertyName
 * @param {number} [badgeCount]   — total conversations awaiting a reply, for the app icon badge
 */
const sendNewMessagePush = async (fcmToken, agentName, visitorName, messagePreview, conversationId, propertyName, badgeCount) => {
  if (!fcmToken) return;

  const title = propertyName ? `${visitorName} replied — ${propertyName}` : `${visitorName} replied`;
  const body  = messagePreview.length > 80
    ? messagePreview.substring(0, 77) + "..."
    : messagePreview;

  const result = await _send(fcmToken, { title, body }, {
    type:           "new_message",
    conversationId: conversationId.toString(),
  }, badgeCount);

  if (!result.ok) {
    console.error(`[FCM] new_message push failed: ${result.error}`);
  }
};

/**
 * Notify the target agent they have been assigned a conversation.
 *
 * @param {string} fcmToken
 * @param {string} assignerName
 * @param {string} subject
 * @param {string} conversationId
 * @param {string} propertyName
 * @param {number} [badgeCount]   — total conversations awaiting a reply, for the app icon badge
 */
const sendAssignedPush = async (fcmToken, assignerName, subject, conversationId, propertyName, badgeCount) => {
  if (!fcmToken) return;

  const title = propertyName ? `Conversation assigned to you — ${propertyName}` : "Conversation assigned to you";
  const body  = `${assignerName} assigned: "${subject}"`;

  const result = await _send(fcmToken, { title, body }, {
    type:           "assigned",
    conversationId: conversationId.toString(),
  }, badgeCount);

  if (!result.ok) {
    console.error(`[FCM] assigned push failed: ${result.error}`);
  }
};

module.exports = {
  chatTag,
  buildClearMessage,
  sendClearChatAlertPush,
  sendNewConversationPush,
  sendAiHandoffPush,
  sendNewMessagePush,
  sendAssignedPush,
};
