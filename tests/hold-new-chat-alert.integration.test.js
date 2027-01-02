/**
 * Held New chat alert (newChatAlert.service): the alert waits for the AI's turn, goes out once if the AI
 * does not resolve the chat, is dropped if it does (or a person acts), survives restarts and is taken
 * back with one silent clear push if it had already gone. Real visitor:message socket wiring; fake model;
 * email and push are mocked (nothing real is sent); in-memory Mongo.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

let MongoMemoryServer;
try {
  ({ MongoMemoryServer } = require("mongodb-memory-server"));
} catch {
  console.error(
    "mongodb-memory-server not installed — run `npm install` (devDependencies) first."
  );
  process.exit(1);
}

const TEST_PORT = 58771;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-holdalert";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-holdalert";
process.env.JWT_ACCESS_EXPIRES = "15m";
process.env.JWT_REFRESH_EXPIRES = "7d";
process.env.APP_URL = `http://localhost:${TEST_PORT}`;
process.env.APP_NAME = "ChatFlow";
process.env.AI_MIN_INTERVAL_MS = "0";
process.env.GEMINI_API_KEY = ""; // never let a real key from a developer .env reach tests (dotenv does not override set vars)
process.env.SUPER_ADMIN_TOKEN = "test-admin-token-0123456789";
process.env.EMAIL_SERVICE_URL = "http://127.0.0.1:1"; // deliberately unreachable — fire-and-forget
process.env.EMAIL_API_KEY = "test";
process.env.TRUST_PROXY = "loopback";
process.env.RATE_LIMIT_AUTH_WINDOW_MS = "60000";
process.env.RATE_LIMIT_AUTH_MAX = "1000";
process.env.RATE_LIMIT_GENERAL_WINDOW_MS = "60000";
process.env.RATE_LIMIT_GENERAL_MAX = "1000";

const { createFakeAi, createFakeIo } = require("./helpers/fakeAi");
const { io: SocketClient } = require("socket.io-client");

let mongod, app, request, mongoose;
const DAY = 24 * 60 * 60 * 1000;
const fakeAi = createFakeAi();



test.before(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_holdalert_test");
  ({ app } = require(path.join(__dirname, "..", "server.js")));
  request = require("supertest");
  mongoose = require("mongoose");
  await new Promise((resolve, reject) => {
    if (mongoose.connection.readyState === 1) return resolve();
    mongoose.connection.once("connected", resolve);
    mongoose.connection.once("error", reject);
    setTimeout(() => reject(new Error("Mongo connection timed out")), 15000);
  });
  await new Promise((r) => setTimeout(r, 300));
  require("../src/services/aiReplyService").setAdapter(fakeAi);
});
test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
  setImmediate(() => process.exit(0));
});

const { serverPort } = require("./helpers/serverPort");
const email = require("../src/services/email.service");
const fcm = require("../src/services/fcm.service");
const alerts = require("../src/services/newChatAlert.service");
const sent = { mail: [], handoffPush: [], newPush: [], clear: [] };
const orig = [email.sendNewConversationNotification, fcm.sendAiHandoffPush, fcm.sendNewConversationPush, fcm.sendClearChatAlertPush];
email.sendNewConversationNotification = (...a) => { sent.mail.push(a); };
fcm.sendAiHandoffPush = async (...a) => { sent.handoffPush.push(a); };
fcm.sendNewConversationPush = async (...a) => { sent.newPush.push(a); };
fcm.sendClearChatAlertPush = async (...a) => { sent.clear.push(a); };
test.after(() => { [email.sendNewConversationNotification, fcm.sendAiHandoffPush, fcm.sendNewConversationPush, fcm.sendClearChatAlertPush] = orig; });
test.beforeEach(() => {
  for (const k of Object.keys(sent)) sent[k].length = 0;
  fakeAi.script(null); fakeAi.calls.length = 0; fakeAi.configured = true;
  process.env.AI_MIN_INTERVAL_MS = "0"; process.env.HOLD_ALERT_MAX_MS = "45000"; delete process.env.HOLD_NEW_CHAT_ALERT;
});
test.afterEach(() => alerts.stop());

const Model = (n) => require(`../src/models/${n}`);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
// Poll instead of guessing a sleep: a loaded machine makes fixed waits flaky.
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return true; await wait(50); } return false; };
const alertsSent = () => sent.newPush.length + sent.handoffPush.length;
const FAQ = "# Shipping\nWe ship within Ghana in 2 to 3 business days.\n\n# Returns\nYou can return unused items within 14 days.";
const Q = "How long does shipping take?";

// Pro tenant, AI on, knowledge base, credits; one offline agent with a device token.
async function world({ balance = 5, pro = true } = {}) {
  const em = `own-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const reg = await request(app).post("/api/v1/auth/register").send({ name: "Owner", email: em, password: "correcthorse1" });
  assert.equal(reg.status, 201);
  const token = reg.body.data.accessToken, tenantId = reg.body.data.tenant._id;
  await Model("Tenant").findByIdAndUpdate(tenantId, { plan: pro ? "pro" : "free", planExpiresAt: pro ? new Date(Date.now() + 30 * DAY) : null, aiReplyCredits: balance });
  const pr = await request(app).post("/api/v1/properties").set("Authorization", `Bearer ${token}`).send({ name: "Osu Shop" });
  const property = await Model("Property").findByIdAndUpdate(pr.body.data.property._id, { "settings.aiAutoReply.enabled": true }, { new: true });
  await request(app).post(`/api/v1/properties/${property._id}/knowledge/text`).set("Authorization", `Bearer ${token}`).send({ title: "FAQ", content: FAQ });
  await Model("Agent").updateMany({ tenantId }, { status: "active", isOnline: false, fcmTokens: [{ token: "tok-1" }] });
  const v = await request(app).post("/api/v1/widget/visitor").send({ widgetId: property.widgetId });
  const sock = SocketClient(`http://[::1]:${serverPort()}`, { auth: { token: v.body.data.visitorToken }, transports: ["websocket"], reconnection: false });
  await new Promise((res, rej) => { sock.on("connect", res); sock.on("connect_error", (e) => rej(new Error(e.message))); setTimeout(() => rej(new Error("connect timeout")), 5000); });
  return { tenantId, token, property, sock, widgetId: property.widgetId };
}
const say = async (w, content, conversationId, ms = 1500) => { w.sock.emit("visitor:message", { content, widgetId: w.widgetId, conversationId }); await wait(ms); };
const convoOf = (w) => Model("Conversation").findOne({ tenantId: w.tenantId });

test("AI answers: no alert at all, no clear, hold dropped", async () => {
  const w = await world();
  await say(w, Q);
  assert.ok(fakeAi.calls.length >= 1, "the AI ran");
  assert.equal(sent.mail.length, 0);
  assert.equal(alertsSent(), 0);
  assert.equal(sent.clear.length, 0);
  const c = await convoOf(w);
  assert.equal(c.pendingAlertAt, null);
  assert.equal(c.newChatAlertSentAt, null);
  w.sock.disconnect();
});

test("AI says it cannot answer (hand-back): exactly one email and one push", async () => {
  const w = await world();
  fakeAi.script(async () => ({ text: "[[NO_ANSWER]]" }));
  await say(w, Q);
  assert.ok((await convoOf(w)).aiHandoffAt);
  assert.equal(sent.mail.length, 1);
  assert.equal(alertsSent(), 1);
  assert.equal(sent.clear.length, 0);
  assert.equal((await convoOf(w)).pendingAlertAt, null);
  w.sock.disconnect();
});

test("AI errors: exactly one alert", async () => {
  const w = await world();
  fakeAi.script(async () => { throw new Error("provider 500"); });
  await say(w, Q);
  assert.equal(sent.mail.length, 1);
  assert.equal(alertsSent(), 1);
  assert.equal(sent.clear.length, 0);
  w.sock.disconnect();
});

test("AI returns nothing usable (no knowledge match and nothing to say) still alerts once", async () => {
  const w = await world();
  await say(w, "qzxv wplm unrelated gibberish words");
  assert.equal(sent.mail.length, 1);
  assert.equal(alertsSent(), 1);
  w.sock.disconnect();
});

test("AI will not run (no credits): the New chat alert goes out immediately, as before", async () => {
  const w = await world({ balance: 0 });
  await say(w, Q);
  assert.equal(sent.newPush.length, 1, "immediate New chat push");
  assert.equal(sent.mail.length, 1);
  assert.equal(fakeAi.calls.length, 0);
  assert.equal((await convoOf(w)).pendingAlertAt, null);
  w.sock.disconnect();
});

test("AI will not run (not Pro): immediate alert", async () => {
  const w = await world({ pro: false });
  await say(w, Q);
  assert.equal(sent.newPush.length, 1);
  assert.equal(sent.mail.length, 1);
  w.sock.disconnect();
});

test("the alert is HELD while the AI thinks, and not sent before it answers", async () => {
  const w = await world();
  fakeAi.script(async () => { await wait(900); return { text: "We ship in 2 to 3 days." }; });
  w.sock.emit("visitor:message", { content: Q, widgetId: w.widgetId });
  assert.ok(await until(async () => (await convoOf(w))?.pendingAlertAt), "held");
  assert.equal(alertsSent(), 0);
  assert.equal(sent.mail.length, 0);
  assert.ok(await until(async () => (await Model("Message").countDocuments({ isAi: true })) >= 1 && !(await convoOf(w)).pendingAlertAt), "AI answered and the hold was dropped");
  await wait(300);
  assert.equal(alertsSent(), 0, "still nothing after the AI answered");
  assert.equal(sent.mail.length, 0);
  w.sock.disconnect();
});

test("safety timer: no outcome in time sends the alert once; a later AI answer sends ONE clear", async () => {
  process.env.HOLD_ALERT_MAX_MS = "300";
  const w = await world();
  fakeAi.script(async () => { await wait(1500); return { text: "We ship in 2 to 3 days." }; });
  w.sock.emit("visitor:message", { content: Q, widgetId: w.widgetId });
  assert.ok(await until(() => sent.newPush.length === 1), "timer sent the alert");
  assert.equal(sent.mail.length, 1);
  assert.equal(sent.clear.length, 0, "AI still running");
  assert.ok(await until(() => sent.clear.length === 1), "one clear after the AI answered");
  await wait(300);
  assert.equal(sent.newPush.length, 1, "no second alert");
  assert.equal(sent.clear.length, 1);
  const [agents, convoId, badge, reason] = sent.clear[0];
  assert.equal(agents.length, 1);
  assert.equal(convoId, String((await convoOf(w))._id));
  assert.equal(typeof badge, "number");
  assert.equal(reason, "ai_answered");
  w.sock.disconnect();
});

test("safety timer fired, then the AI hands back: no second pair and no clear", async () => {
  process.env.HOLD_ALERT_MAX_MS = "300";
  const w = await world();
  fakeAi.script(async () => { await wait(1500); return { text: "[[NO_ANSWER]]" }; });
  w.sock.emit("visitor:message", { content: Q, widgetId: w.widgetId });
  assert.ok(await until(() => sent.newPush.length === 1), "timer sent the alert");
  assert.ok(await until(async () => (await convoOf(w)).aiHandoffAt), "AI handed back");
  await wait(400);
  assert.equal(sent.newPush.length, 1);
  assert.equal(sent.handoffPush.length, 0);
  assert.equal(sent.mail.length, 1);
  assert.equal(sent.clear.length, 0);
  assert.ok((await convoOf(w)).aiHandoffAt);
  w.sock.disconnect();
});

test("hold switched off (HOLD_NEW_CHAT_ALERT=false): alert goes out at once, AI answer then clears it", async () => {
  process.env.HOLD_NEW_CHAT_ALERT = "false";
  const w = await world();
  await say(w, Q);
  assert.equal(sent.newPush.length, 1);
  assert.equal(sent.mail.length, 1);
  assert.equal(sent.clear.length, 1);
  w.sock.disconnect();
});

test("a second visitor message after the alert sends nothing extra", async () => {
  const w = await world();
  fakeAi.script(async () => ({ text: "[[NO_ANSWER]]" }));
  await say(w, Q);
  const c = await convoOf(w);
  const mail = sent.mail.length, push = alertsSent();
  assert.equal(mail, 1);
  await say(w, "hello? anyone there?", String(c._id));
  assert.equal(sent.mail.length, mail);
  assert.equal(alertsSent(), push);
  w.sock.disconnect();
});

test("restart recovery: two instances sweeping the same overdue hold send the alert once", async () => {
  const w = await world();
  const visitor = await Model("Visitor").findOne({ propertyId: w.property._id });
  const c = await Model("Conversation").create({
    visitorId: visitor._id, propertyId: w.property._id, tenantId: w.tenantId, status: "pending", subject: "Where are you?",
    unreadByAgent: 1, pendingAlertAt: new Date(Date.now() - 120000), pendingAlertKind: "new_chat", pendingAlertPreview: "Where are you?",
  });
  const results = await Promise.all([alerts.sweep(), alerts.sweep()]);
  assert.equal(results[0] + results[1], 1, "exactly one instance sent");
  assert.equal(sent.newPush.length, 1);
  assert.equal(sent.mail.length, 1);
  assert.equal((await Model("Conversation").findById(c._id)).pendingAlertAt, null);
  await alerts.sweep();
  assert.equal(sent.newPush.length, 1, "a later sweep sends nothing more");
  w.sock.disconnect();
});

test("a young hold found on boot is not sent early; it is sent when its time is up", async () => {
  process.env.HOLD_ALERT_MAX_MS = "400";
  const w = await world();
  const visitor = await Model("Visitor").findOne({ propertyId: w.property._id });
  await Model("Conversation").create({
    visitorId: visitor._id, propertyId: w.property._id, tenantId: w.tenantId, status: "pending", subject: "hey",
    pendingAlertAt: new Date(), pendingAlertKind: "new_chat", pendingAlertPreview: "hey",
  });
  assert.equal(await alerts.sweep(), 0);
  assert.equal(alertsSent(), 0);
  await wait(900);
  assert.equal(sent.newPush.length, 1, "the timer armed by the sweep fired");
  w.sock.disconnect();
});

test("a person replying, assigning, closing, or an agent coming online cancels the hold", async () => {
  const w = await world();
  const visitor = await Model("Visitor").findOne({ propertyId: w.property._id });
  const mk = () => Model("Conversation").create({
    visitorId: visitor._id, propertyId: w.property._id, tenantId: w.tenantId, status: "pending", subject: "hey",
    pendingAlertAt: new Date(), pendingAlertKind: "new_chat", pendingAlertPreview: "hey",
  });
  const auth = { Authorization: `Bearer ${w.token}` };
  // close
  let c = await mk();
  assert.equal((await request(app).put(`/api/v1/conversations/${c._id}/close`).set(auth)).status, 200);
  assert.equal((await Model("Conversation").findById(c._id)).pendingAlertAt, null);
  // reply
  c = await mk();
  const r = await request(app).post("/api/v1/messages").set(auth).send({ conversationId: String(c._id), content: "On it" });
  assert.ok(r.status < 300, `reply failed ${r.status} ${r.text}`);
  assert.equal((await Model("Conversation").findById(c._id)).pendingAlertAt, null);
  // agent comes online (socket agent:join)
  c = await mk();
  await alerts.cancelForTenant(w.tenantId);
  assert.equal((await Model("Conversation").findById(c._id)).pendingAlertAt, null);
  // and nothing is sent later
  await alerts.sweep();
  assert.equal(alertsSent(), 0);
  assert.equal(sent.mail.length, 0);
  w.sock.disconnect();
});

test("a held alert is dropped, not sent, when an agent is online by the time it is released", async () => {
  const w = await world();
  const visitor = await Model("Visitor").findOne({ propertyId: w.property._id });
  const c = await Model("Conversation").create({
    visitorId: visitor._id, propertyId: w.property._id, tenantId: w.tenantId, status: "pending", subject: "hey",
    pendingAlertAt: new Date(Date.now() - 999999), pendingAlertKind: "new_chat", pendingAlertPreview: "hey",
  });
  await Model("Agent").updateMany({ tenantId: w.tenantId }, { isOnline: true });
  await alerts.sweep();
  assert.equal(alertsSent(), 0);
  assert.equal((await Model("Conversation").findById(c._id)).pendingAlertAt, null);
  w.sock.disconnect();
});

test("no clear when the chat needs a person", async () => {
  const w = await world();
  const visitor = await Model("Visitor").findOne({ propertyId: w.property._id });
  const c = await Model("Conversation").create({
    visitorId: visitor._id, propertyId: w.property._id, tenantId: w.tenantId, status: "pending", subject: "hey",
    newChatAlertSentAt: new Date(), aiHandoffAt: new Date(),
  });
  assert.equal(await alerts.clearIfAlerted(c._id), false);
  assert.equal(sent.clear.length, 0);
  await Model("Conversation").findByIdAndUpdate(c._id, { aiHandoffAt: null, assignedAgentId: (await Model("Agent").findOne({ tenantId: w.tenantId }))._id });
  assert.equal(await alerts.clearIfAlerted(c._id), false);
  await Model("Conversation").findByIdAndUpdate(c._id, { assignedAgentId: null });
  assert.equal(await alerts.clearIfAlerted(c._id), true);
  assert.equal(await alerts.clearIfAlerted(c._id), false, "only once");
  assert.equal(sent.clear.length, 1);
  w.sock.disconnect();
});

test("clear push message shape: data-only, background priority on iOS, high on Android, stable tag", () => {
  const m = fcm.buildClearMessage("abc123", 2, "ai_answered");
  assert.equal(m.notification, undefined);
  assert.deepEqual(m.data, { type: "clear_chat_alert", conversationId: "abc123", reason: "ai_answered", tag: "chat_abc123", badge: "2" });
  assert.equal(m.android.priority, "high");
  assert.equal(m.apns.headers["apns-priority"], "5");
  assert.equal(m.apns.headers["apns-push-type"], "background");
  assert.equal(m.apns.payload.aps.contentAvailable, true);
  assert.equal(m.apns.payload.aps.badge, 2);
});
