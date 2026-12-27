/**
 * A first visitor message that is immediately handed to a person sends ONE email and ONE push per agent (not New chat + handoff). Real visitor:message socket wiring. Fake Helply + fake model, in-memory Mongo.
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

const TEST_PORT = 58764;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-firstmsg";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-firstmsg";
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
  process.env.MONGO_URI = mongod.getUri("chatflow_firstmsg_test");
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
const sent = { mail: [], handoffPush: [], newPush: [] };
const orig = [email.sendNewConversationNotification, fcm.sendAiHandoffPush, fcm.sendNewConversationPush];
email.sendNewConversationNotification = (...a) => { sent.mail.push(a); };
fcm.sendAiHandoffPush = async (...a) => { sent.handoffPush.push(a); };
fcm.sendNewConversationPush = async (...a) => { sent.newPush.push(a); };
test.after(() => { [email.sendNewConversationNotification, fcm.sendAiHandoffPush, fcm.sendNewConversationPush] = orig; });
test.beforeEach(() => { sent.mail.length = 0; sent.handoffPush.length = 0; sent.newPush.length = 0; fakeAi.script(null); fakeAi.calls.length = 0; fakeAi.configured = true; process.env.AI_MIN_INTERVAL_MS = "0"; });

const Model = (n) => require(`../src/models/${n}`);
const pushes = () => sent.handoffPush.length + sent.newPush.length;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Pro tenant, AI auto-reply on, NO credits so every AI attempt hands straight to a person.
async function world({ online = false } = {}) {
  const em = `own-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const reg = await request(app).post("/api/v1/auth/register").send({ name: "Owner", email: em, password: "correcthorse1" });
  assert.equal(reg.status, 201);
  const token = reg.body.data.accessToken, tenantId = reg.body.data.tenant._id;
  await Model("Tenant").findByIdAndUpdate(tenantId, { plan: "pro", planExpiresAt: new Date(Date.now() + 30 * DAY), aiReplyCredits: 0 });
  const pr = await request(app).post("/api/v1/properties").set("Authorization", `Bearer ${token}`).send({ name: "Osu Shop" });
  const property = await Model("Property").findByIdAndUpdate(pr.body.data.property._id, { "settings.aiAutoReply.enabled": true }, { new: true });
  // the owner agent is created at registration: make it the single, offline (or online) agent
  await Model("Agent").updateMany({ tenantId }, { status: "active", isOnline: online, fcmTokens: [{ token: "tok-1" }] });
  const v = await request(app).post("/api/v1/widget/visitor").send({ widgetId: property.widgetId });
  const sock = SocketClient(`http://[::1]:${serverPort()}`, { auth: { token: v.body.data.visitorToken }, transports: ["websocket"], reconnection: false });
  await new Promise((res, rej) => { sock.on("connect", res); sock.on("connect_error", (e) => rej(new Error(e.message))); setTimeout(() => rej(new Error("connect timeout")), 5000); });
  return { tenantId, property, sock, widgetId: property.widgetId };
}
const say = async (w, content, conversationId) => { w.sock.emit("visitor:message", { content, widgetId: w.widgetId, conversationId }); await wait(1200); };
const firstConvo = (w) => Model("Conversation").findOne({ tenantId: w.tenantId });

test("first message handed straight to a person: one email and one push, not two", async () => {
  const w = await world();
  await say(w, "I need to speak to someone about my order");
  const c = await firstConvo(w);
  assert.ok(c.aiHandoffAt, "handoff happened");
  assert.equal(c.status, "pending");
  assert.equal(sent.mail.length, 1, "one email");
  assert.equal(pushes(), 1, "one push");
  assert.doesNotMatch(String(sent.mail[0][2]), /handed this back/);
  w.sock.disconnect();
});

test("a handoff later in the conversation still notifies once", async () => {
  const w = await world();
  // an earlier message already notified (cooldown running) and the AI answered fine / was off
  const visitor = await Model("Visitor").findOne({ propertyId: w.property._id });
  const c = await Model("Conversation").create({ visitorId: visitor._id, propertyId: w.property._id, tenantId: w.tenantId, status: "open", subject: "hi", lastAgentNotifiedAt: new Date() });
  await say(w, "actually I want a real person", String(c._id));
  assert.ok((await Model("Conversation").findById(c._id)).aiHandoffAt);
  assert.equal(sent.mail.length, 1, "one email (the handoff)");
  assert.match(String(sent.mail[0][2]), /handed this back/);
  assert.equal(sent.handoffPush.length, 1);
  assert.equal(sent.newPush.length, 0);
  w.sock.disconnect();
});

test("a second visitor message after the handoff sends nothing extra", async () => {
  const w = await world();
  await say(w, "I need to speak to someone");
  const c = await firstConvo(w);
  const mail = sent.mail.length, push = pushes();
  assert.equal(mail, 1);
  await say(w, "hello? anyone?", String(c._id));
  assert.equal(sent.mail.length, mail);
  assert.equal(pushes(), push);
  w.sock.disconnect();
});

test("agent online: no notifications and no handoff push (unchanged)", async () => {
  const w = await world({ online: true });
  await say(w, "I need to speak to someone");
  assert.equal(sent.mail.length, 0);
  assert.equal(pushes(), 0);
  w.sock.disconnect();
});
