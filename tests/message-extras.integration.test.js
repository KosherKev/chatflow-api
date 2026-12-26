/**
 * Idempotent sends, quoted replies and reactions.
 * Same infra as tests/messaging.integration.test.js.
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

const TEST_PORT = 58742;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-extras";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-extras";
process.env.JWT_ACCESS_EXPIRES = "15m";
process.env.JWT_REFRESH_EXPIRES = "7d";
process.env.APP_URL = `http://localhost:${TEST_PORT}`;
process.env.APP_NAME = "ChatFlow";
process.env.EMAIL_SERVICE_URL = "http://127.0.0.1:1"; // deliberately unreachable — fire-and-forget
process.env.EMAIL_API_KEY = "test";
process.env.TRUST_PROXY = "loopback";
// Generous — these tests aren't exercising rate limiting and shouldn't trip it.
process.env.RATE_LIMIT_AUTH_WINDOW_MS = "60000";
process.env.RATE_LIMIT_AUTH_MAX = "1000";
process.env.RATE_LIMIT_GENERAL_WINDOW_MS = "60000";
process.env.RATE_LIMIT_GENERAL_MAX = "1000";

let mongod;
let app;
let request;
let mongoose;
let Client; // socket.io-client

test.before(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_extras_test");

  ({ app } = require(path.join(__dirname, "..", "server.js")));
  request = require("supertest");
  mongoose = require("mongoose");
  ({ io: Client } = require("socket.io-client"));

  await new Promise((resolve, reject) => {
    if (mongoose.connection.readyState === 1) return resolve();
    mongoose.connection.once("connected", resolve);
    mongoose.connection.once("error", reject);
    setTimeout(() => reject(new Error("Mongo connection timed out")), 15000);
  });

  // server.js's own httpServer.listen(TEST_PORT) already fires as a require()
  // side effect — give it a moment to be actually accepting connections
  // before any test tries to open a socket against it.
  await new Promise((resolve) => setTimeout(resolve, 300));
});

test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
  setImmediate(() => process.exit(0));
});

// ─── Shared setup helper: tenant + property + visitor ──────────────────────

async function setupTenantPropertyVisitor() {
  const email = `owner-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const registerRes = await request(app)
    .post("/api/v1/auth/register")
    .send({ name: "Msg Test Owner", email, password: "correcthorse1" });
  const tenantToken = registerRes.body.data.accessToken;
  const tenantId = registerRes.body.data.tenant._id;

  const propRes = await request(app)
    .post("/api/v1/properties")
    .set("Authorization", `Bearer ${tenantToken}`)
    .send({ name: "Test Site" });
  const widgetId = propRes.body.data.property.widgetId;
  const propertyId = propRes.body.data.property._id;

  const visitorRes = await request(app)
    .post("/api/v1/widget/visitor")
    .send({ widgetId });
  const visitorToken = visitorRes.body.data.visitorToken;
  const visitorIdStr = visitorRes.body.data.visitor.visitorId;

  return { tenantToken, tenantId, widgetId, propertyId, visitorToken, visitorIdStr };
}


async function seedConversation() {
  const ctx = await setupTenantPropertyVisitor();
  const Visitor = require("../src/models/Visitor");
  const Conversation = require("../src/models/Conversation");
  const visitor = await Visitor.findOne({ visitorId: ctx.visitorIdStr });
  const conversation = await Conversation.create({
    visitorId: visitor._id, propertyId: ctx.propertyId, tenantId: ctx.tenantId,
    status: "open", subject: "edit test",
  });
  return { ...ctx, visitor, conversation };
}

const send = (ctx, content) =>
  request(app).post("/api/v1/messages")
    .set("Authorization", `Bearer ${ctx.tenantToken}`)
    .send({ conversationId: ctx.conversation._id.toString(), content });

const sendWith = (ctx, body) =>
  request(app).post("/api/v1/messages")
    .set("Authorization", `Bearer ${ctx.tenantToken}`)
    .send({ conversationId: ctx.conversation._id.toString(), ...body });

test("idempotency: a retry with the same clientId returns the first message, no duplicate", async () => {
  const ctx = await seedConversation();
  const Message = require("../src/models/Message");
  const Conversation = require("../src/models/Conversation");
  const a = await sendWith(ctx, { content: "hello", clientId: "local-1" });
  const b = await sendWith(ctx, { content: "hello", clientId: "local-1" });
  assert.equal(a.status, 201);
  assert.equal(b.status, 200);
  assert.equal(a.body.data.message._id, b.body.data.message._id);
  assert.equal(await Message.countDocuments({ conversationId: ctx.conversation._id }), 1);
  // the retry must not bump the visitor's unread count a second time
  const conv = await Conversation.findById(ctx.conversation._id).lean();
  assert.equal(conv.unreadByVisitor, 1);
});

test("idempotency: concurrent attempts with one clientId collapse to one message", async () => {
  const ctx = await seedConversation();
  const Message = require("../src/models/Message");
  const rs = await Promise.all(
    [1, 2, 3].map(() => sendWith(ctx, { content: "race", clientId: "local-race" }))
  );
  assert.ok(rs.every((r) => r.status === 200 || r.status === 201));
  assert.equal(new Set(rs.map((r) => r.body.data.message._id)).size, 1);
  assert.equal(await Message.countDocuments({ conversationId: ctx.conversation._id }), 1);
});

test("idempotency: different clientIds (or none) still create separate messages", async () => {
  const ctx = await seedConversation();
  const Message = require("../src/models/Message");
  await sendWith(ctx, { content: "one", clientId: "local-a" });
  await sendWith(ctx, { content: "two", clientId: "local-b" });
  await sendWith(ctx, { content: "three" });
  await sendWith(ctx, { content: "four" });
  assert.equal(await Message.countDocuments({ conversationId: ctx.conversation._id }), 4);
});

test("reply: stores a snapshot of the quoted message and returns it in history", async () => {
  const ctx = await seedConversation();
  const Message = require("../src/models/Message");
  const original = await Message.create({
    conversationId: ctx.conversation._id, tenantId: ctx.tenantId,
    senderId: ctx.visitor.visitorId, senderType: "visitor", type: "text", content: "Is parking free?",
  });
  const res = await sendWith(ctx, { content: "Yes it is", replyToId: original._id.toString() });
  assert.equal(res.status, 201);
  assert.equal(res.body.data.message.replyTo.content, "Is parking free?");
  assert.equal(res.body.data.message.replyTo.senderType, "visitor");

  const hist = await request(app)
    .get(`/api/v1/conversations/${ctx.conversation._id}/messages`)
    .set("Authorization", `Bearer ${ctx.tenantToken}`);
  const m = hist.body.data.messages.find((x) => x._id === res.body.data.message._id);
  assert.equal(m.replyTo.messageId, original._id.toString());
  assert.equal(m.replyTo.content, "Is parking free?");
});

test("reply: a message from another conversation is ignored, not quoted", async () => {
  const ctx = await seedConversation();
  const other = await seedConversation();
  const Message = require("../src/models/Message");
  const foreign = await Message.create({
    conversationId: other.conversation._id, tenantId: other.tenantId,
    senderId: "system", senderType: "agent", type: "text", content: "secret elsewhere",
  });
  const res = await sendWith(ctx, { content: "hi", replyToId: foreign._id.toString() });
  assert.equal(res.status, 201);
  assert.ok(!res.body.data.message.replyTo?.messageId);
});

test("reactions: set, switch, toggle off, and reject unsupported emoji", async () => {
  const ctx = await seedConversation();
  const sent = await sendWith(ctx, { content: "nice" });
  const id = sent.body.data.message._id;
  const react = (emoji) => request(app).put(`/api/v1/messages/${id}/reaction`)
    .set("Authorization", `Bearer ${ctx.tenantToken}`).send({ emoji });

  let r = await react("👍");
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.data.message.reactions.map((x) => x.emoji), ["👍"]);
  r = await react("❤️");
  assert.deepEqual(r.body.data.message.reactions.map((x) => x.emoji), ["❤️"]); // replaces, one per agent
  r = await react("❤️");
  assert.equal(r.body.data.message.reactions.length, 0); // same emoji again clears
  r = await react("👍");
  r = await react("");
  assert.equal(r.body.data.message.reactions.length, 0);
  assert.equal((await react("🦄")).status, 400);
});

test("reactions: another tenant cannot react to the message", async () => {
  const ctx = await seedConversation();
  const stranger = await setupTenantPropertyVisitor();
  const sent = await sendWith(ctx, { content: "private" });
  const res = await request(app).put(`/api/v1/messages/${sent.body.data.message._id}/reaction`)
    .set("Authorization", `Bearer ${stranger.tenantToken}`).send({ emoji: "👍" });
  assert.equal(res.status, 404);
});
