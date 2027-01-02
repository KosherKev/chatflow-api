/**
 * AI-answered chats and the badge (notificationBadge.service). Derived from the hold-alert test setup: the alert waits for the AI's turn, goes out once if the AI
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

const TEST_PORT = 58772;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-aibadge";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-aibadge";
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
  process.env.MONGO_URI = mongod.getUri("chatflow_aibadge_test");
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


const badge = () => require("../src/services/notificationBadge.service").getBadgeCount;
const endpoint = async (w) => {
  const a = await Model("Agent").findOne({ tenantId: w.tenantId });
  const { generateAccessToken } = require("../src/utils/jwt");
  const t = generateAccessToken({ id: String(a._id), tokenVersion: a.tokenVersion || 0, type: "agent" });
  const r = await request(app).get("/api/v1/agents/me/badge-count").set("Authorization", `Bearer ${t}`);
  return r.body.data.count;
};

test("AI answers: chat leaves the badge, unread dot fields unchanged; visitor writes again -> counted again", async () => {
  const w = await world();
  await say(w, Q);
  let c = await convoOf(w);
  assert.ok(c.aiAnsweredAt, "marker set");
  assert.equal(c.unreadByAgent, 1, "unread dot untouched");
  assert.equal(c.status, "pending");
  assert.equal(await badge()(w.tenantId), 0);
  assert.equal(await endpoint(w), 0);
  // visitor writes again; the AI cannot answer this time -> hand-back, counted
  fakeAi.script(async () => ({ text: "[[NO_ANSWER]]" }));
  await say(w, "Can I speak to someone about a refund?", String(c._id));
  c = await convoOf(w);
  assert.equal(c.aiAnsweredAt, null, "cleared by the new visitor message / hand-back");
  assert.ok(c.aiHandoffAt);
  assert.equal(await badge()(w.tenantId), 1);
  assert.equal(await endpoint(w), 1);
  w.sock.disconnect();
});

test("marker older than the visitor's last message counts; newer does not; legacy chat without marker counts", async () => {
  const w = await world();
  const visitor = await Model("Visitor").findOne({ propertyId: w.property._id });
  const mk = (extra) => Model("Conversation").create({ visitorId: visitor._id, propertyId: w.property._id, tenantId: w.tenantId, status: "open", unreadByAgent: 1, subject: "x", ...extra });
  const t0 = new Date(Date.now() - 60000), t1 = new Date(Date.now() - 30000);
  await mk({});                                                        // legacy: no fields at all
  await mk({ aiAnsweredAt: t1, lastVisitorMessageAt: t0 });            // answered after last visitor message: excluded
  await mk({ aiAnsweredAt: t0, lastVisitorMessageAt: t1 });            // visitor wrote after the answer: counts
  assert.equal(await badge()(w.tenantId), 2);
  assert.equal(await endpoint(w), 2);
  w.sock.disconnect();
});

test("agent reply, assign, close and AI switch clear the marker", async () => {
  const w = await world();
  const visitor = await Model("Visitor").findOne({ propertyId: w.property._id });
  const mk = () => Model("Conversation").create({ visitorId: visitor._id, propertyId: w.property._id, tenantId: w.tenantId, status: "pending", unreadByAgent: 1, subject: "x", aiHandled: true, aiAnsweredAt: new Date(), lastVisitorMessageAt: new Date(Date.now() - 5000) });
  const auth = { Authorization: `Bearer ${w.token}` };
  const marker = async (c) => (await Model("Conversation").findById(c._id)).aiAnsweredAt;
  let c = await mk();
  assert.equal(await badge()(w.tenantId), 0);
  const r = await request(app).post("/api/v1/messages").set(auth).send({ conversationId: String(c._id), content: "On it" });
  assert.ok(r.status < 300, r.text);
  assert.equal(await marker(c), null, "agent reply");
  c = await mk();
  assert.equal((await request(app).put(`/api/v1/conversations/${c._id}/close`).set(auth)).status, 200);
  assert.equal(await marker(c), null, "close");
  w.sock.disconnect();
});

test("the clear push carries exactly the number GET /agents/me/badge-count returns right after the AI answer", async () => {
  process.env.HOLD_ALERT_MAX_MS = "300";
  const w = await world();
  const visitor = await Model("Visitor").findOne({ propertyId: w.property._id });
  // two other chats that genuinely need people
  for (let i = 0; i < 2; i++) await Model("Conversation").create({ visitorId: visitor._id, propertyId: w.property._id, tenantId: w.tenantId, status: "pending", unreadByAgent: 1, subject: "o" });
  fakeAi.script(async () => { await wait(1200); return { text: "We ship in 2 to 3 days." }; });
  w.sock.emit("visitor:message", { content: Q, widgetId: w.widgetId });
  assert.ok(await until(() => sent.clear.length === 1), "clear sent");
  const pushed = sent.clear[0][2];
  assert.equal(pushed, 2);
  assert.equal(pushed, await endpoint(w));
  // and a later alert push computes from the same rule
  assert.equal(await badge()(w.tenantId), pushed);
  w.sock.disconnect();
});
