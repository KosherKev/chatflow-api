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

// ── Internal send helper ──────────────────────────────────────────────────────

/**
 * Send a push notification to a single FCM token.
 * Returns { ok: true, messageId } or { ok: false, error }.
 */
const _send = async (token, notification, data = {}) => {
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
        },
      },
      apns: {
        payload: {
          aps: {
            sound: "default",
            badge: 1,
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
const _sendMulticast = async (tokens, notification, data = {}) => {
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
        notification: { sound: "default", channelId: "chatflow_messages" },
      },
      apns: {
        payload: { aps: { sound: "default", badge: 1 } },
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

// ── Public API ─────────────────────────────────────────────────────────────────

/**
 * Notify an agent of a new conversation.
 * Sent to every offline agent on the tenant that has a registered FCM token.
 *
 * @param {Array<{fcmToken: string, name: string}>} agents
 * @param {string} tenantName
 * @param {string} subject         — first message text (conversation subject)
 * @param {string} conversationId
 */
const sendNewConversationPush = async (agents, tenantName, subject, conversationId) => {
  const tokens = agents.map((a) => a.fcmToken).filter(Boolean);
  if (tokens.length === 0) return;

  const title = `New chat — ${tenantName}`;
  const body  = subject.length > 80 ? subject.substring(0, 77) + "..." : subject;

  const results = await _sendMulticast(tokens, { title, body }, {
    type:           "new_conversation",
    conversationId: conversationId.toString(),
    tenantName,
  });

  results.forEach((r) => {
    if (!r.ok) console.error(`[FCM] new_conversation push failed for token ${r.token?.slice(0, 20)}...: ${r.error}`);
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
 */
const sendNewMessagePush = async (fcmToken, agentName, visitorName, messagePreview, conversationId) => {
  if (!fcmToken) return;

  const title = `${visitorName} replied`;
  const body  = messagePreview.length > 80
    ? messagePreview.substring(0, 77) + "..."
    : messagePreview;

  const result = await _send(fcmToken, { title, body }, {
    type:           "new_message",
    conversationId: conversationId.toString(),
  });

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
 */
const sendAssignedPush = async (fcmToken, assignerName, subject, conversationId) => {
  if (!fcmToken) return;

  const title = "Conversation assigned to you";
  const body  = `${assignerName} assigned: "${subject}"`;

  const result = await _send(fcmToken, { title, body }, {
    type:           "assigned",
    conversationId: conversationId.toString(),
  });

  if (!result.ok) {
    console.error(`[FCM] assigned push failed: ${result.error}`);
  }
};

module.exports = {
  sendNewConversationPush,
  sendNewMessagePush,
  sendAssignedPush,
};
