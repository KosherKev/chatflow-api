/**
 * Agent edit / delete of their own messages (PUT/DELETE /api/v1/messages/:id).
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

const TEST_PORT = 58741;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-edit";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-edit";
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
  process.env.MONGO_URI = mongod.getUri("chatflow_edit_test");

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

test("edit: owner can edit own message; editedAt is set and history shows it", async () => {
  const ctx = await seedConversation();
  const sent = await send(ctx, "helo");
  const id = sent.body.data.message._id;

  const res = await request(app).put(`/api/v1/messages/${id}`)
    .set("Authorization", `Bearer ${ctx.tenantToken}`).send({ content: "hello" });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.message.content, "hello");
  assert.ok(res.body.data.message.editedAt);

  const hist = await request(app)
    .get(`/api/v1/conversations/${ctx.conversation._id}/messages`)
    .set("Authorization", `Bearer ${ctx.tenantToken}`);
  const m = hist.body.data.messages.find((x) => x._id === id);
  assert.equal(m.content, "hello");
  assert.ok(m.editedAt);
});

test("edit: empty content is rejected; visitor messages cannot be edited or deleted", async () => {
  const ctx = await seedConversation();
  const sent = await send(ctx, "hi");
  const id = sent.body.data.message._id;
  const empty = await request(app).put(`/api/v1/messages/${id}`)
    .set("Authorization", `Bearer ${ctx.tenantToken}`).send({ content: "   " });
  assert.equal(empty.status, 400);

  const Message = require("../src/models/Message");
  const vmsg = await Message.create({
    conversationId: ctx.conversation._id, tenantId: ctx.tenantId,
    senderId: ctx.visitor.visitorId, senderType: "visitor", type: "text", content: "visitor says",
  });
  const e = await request(app).put(`/api/v1/messages/${vmsg._id}`)
    .set("Authorization", `Bearer ${ctx.tenantToken}`).send({ content: "forged" });
  assert.equal(e.status, 403);
  const d = await request(app).delete(`/api/v1/messages/${vmsg._id}`)
    .set("Authorization", `Bearer ${ctx.tenantToken}`);
  assert.equal(d.status, 403);
});

test("edit: refused after the 15 minute window", async () => {
  const ctx = await seedConversation();
  const Message = require("../src/models/Message");
  const old = await Message.create({
    conversationId: ctx.conversation._id, tenantId: ctx.tenantId,
    senderId: "system", senderType: "agent", type: "text", content: "old",
    createdAt: new Date(Date.now() - 20 * 60 * 1000),
  });
  const res = await request(app).put(`/api/v1/messages/${old._id}`)
    .set("Authorization", `Bearer ${ctx.tenantToken}`).send({ content: "new" });
  assert.equal(res.status, 400);
});

test("delete: soft-deletes (content cleared, deletedAt set), any age", async () => {
  const ctx = await seedConversation();
  const Message = require("../src/models/Message");
  const old = await Message.create({
    conversationId: ctx.conversation._id, tenantId: ctx.tenantId,
    senderId: "system", senderType: "agent", type: "text", content: "secret",
    createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
  });
  const res = await request(app).delete(`/api/v1/messages/${old._id}`)
    .set("Authorization", `Bearer ${ctx.tenantToken}`);
  assert.equal(res.status, 200);
  const row = await Message.findById(old._id).lean();
  assert.equal(row.content, "");
  assert.ok(row.deletedAt);
  // can't edit a deleted message
  const again = await request(app).put(`/api/v1/messages/${old._id}`)
    .set("Authorization", `Bearer ${ctx.tenantToken}`).send({ content: "undo" });
  assert.equal(again.status, 403);
});
