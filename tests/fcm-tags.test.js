/**
 * Every alert push for a conversation carries a stable tag (Android) and thread id (iOS) derived from the
 * conversation id, so the silent clear push can target it. firebase-admin is mocked: nothing is sent.
 */
const test = require("node:test");
const assert = require("node:assert/strict");

const calls = [];
const fakeAdmin = {
  initializeApp: () => ({}),
  credential: { cert: () => ({}), applicationDefault: () => ({}) },
  messaging: () => ({
    send: async (m) => { calls.push(m); return "id1"; },
    sendEachForMulticast: async (m) => { calls.push(m); return { responses: m.tokens.map(() => ({ success: true, messageId: "x" })) }; },
  }),
};
require.cache[require.resolve("firebase-admin")] = { id: "firebase-admin", filename: "firebase-admin", loaded: true, exports: fakeAdmin };
process.env.FIREBASE_PROJECT_ID = "test-project";
process.env.FIREBASE_CLIENT_EMAIL = "x@test.invalid";
process.env.FIREBASE_PRIVATE_KEY = "not-a-real-key";
const fcm = require("../src/services/fcm.service");

test.beforeEach(() => { calls.length = 0; });

test("new conversation, ai handoff, new message and assigned pushes carry tag and thread id", async () => {
  await fcm.sendNewConversationPush([{ fcmToken: "t" }], "Shop", "hi", "c1", 3);
  await fcm.sendAiHandoffPush([{ fcmToken: "t" }], "Shop", "hi", "c1", 3);
  await fcm.sendNewMessagePush("t", null, "V", "hi", "c1", "Shop", 3);
  await fcm.sendAssignedPush("t", "A", "subj", "c1", "Shop", 3);
  assert.equal(calls.length, 4);
  for (const m of calls) {
    assert.equal(m.android.notification.tag, "chat_c1");
    assert.equal(m.apns.payload.aps.threadId, "chat_c1");
    assert.equal(m.data.conversationId, "c1");
    assert.equal(m.apns.payload.aps.badge, 3);
  }
});

test("clear push is data-only and silent", async () => {
  await fcm.sendClearChatAlertPush([{ fcmToken: "t" }], "c1", 1, "ai_answered");
  assert.equal(calls.length, 1);
  const m = calls[0];
  assert.equal(m.notification, undefined);
  assert.equal(m.android.notification, undefined);
  assert.equal(m.data.type, "clear_chat_alert");
  assert.deepEqual(m.tokens, ["t"]);
});
