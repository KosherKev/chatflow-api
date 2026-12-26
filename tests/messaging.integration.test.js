/**
 * Regression coverage for AUDIT_2026-09-21.md F-01 and F-02 — both found by
 * code-reading during the audit, neither previously covered by any test.
 *
 *   F-01 — visitor messages were broadcast via two SEPARATE io.to(...).emit()
 *          calls (conversation room, then tenant room). Any agent socket
 *          joined to both rooms — i.e. every agent with that conversation
 *          open — received `message:new` twice for one message.
 *   F-02 — GET .../messages paginated with an ascending sort but a
 *          start-from-the-beginning `skip`, so "page 1" returned the OLDEST
 *          messages instead of the most recent, and "load more" walked
 *          forward in time instead of backward.
 *
 * Same infra pattern as tests/security.integration.test.js: real in-memory
 * MongoDB + a real listening HTTP server. For F-01 specifically we also need
 * server.js's own Socket.IO server actually listening (not just supertest's
 * per-request ephemeral binding), so PORT is pinned to a fixed high port for
 * this file's process rather than left as "0".
 *
 * Run with: npm test
 */
const test = require("node:test");
const { serverPort } = require("./helpers/serverPort");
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

const TEST_PORT = 58734;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-msg";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-msg";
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
  process.env.MONGO_URI = mongod.getUri("chatflow_msg_test");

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

// ─── F-02 — message pagination direction ────────────────────────────────────

test("F-02: GET conversation messages — page 1 returns the MOST RECENT messages, not the oldest", async () => {
  const { tenantToken, tenantId, propertyId, visitorIdStr } = await setupTenantPropertyVisitor();

  const Visitor = require("../src/models/Visitor");
  const Conversation = require("../src/models/Conversation");
  const Message = require("../src/models/Message");

  const visitor = await Visitor.findOne({ visitorId: visitorIdStr });
  const conversation = await Conversation.create({
    visitorId: visitor._id,
    propertyId,
    tenantId,
    status: "open",
    subject: "pagination test",
  });

  // Seed 55 messages with strictly increasing timestamps, content encodes
  // its own chronological index so ordering can be asserted directly.
  const base = Date.now() - 1000 * 60 * 60; // 1 hour ago
  const TOTAL = 55;
  for (let i = 0; i < TOTAL; i++) {
    await Message.create({
      conversationId: conversation._id,
      tenantId,
      senderId: visitor.visitorId,
      senderType: "visitor",
      type: "text",
      content: `msg-${i}`,
      createdAt: new Date(base + i * 1000),
    });
  }

  const page1 = await request(app)
    .get(`/api/v1/conversations/${conversation._id}/messages?page=1&limit=50`)
    .set("Authorization", `Bearer ${tenantToken}`);

  assert.equal(page1.status, 200);
  assert.equal(page1.body.data.messages.length, 50);
  // Most recent 50 of 55 = msg-5 .. msg-54, still ascending within the page.
  assert.equal(page1.body.data.messages[0].content, "msg-5");
  assert.equal(page1.body.data.messages[49].content, "msg-54");

  const page2 = await request(app)
    .get(`/api/v1/conversations/${conversation._id}/messages?page=2&limit=50`)
    .set("Authorization", `Bearer ${tenantToken}`);

  assert.equal(page2.status, 200);
  assert.equal(page2.body.data.messages.length, 5);
  // The remaining oldest 5, no overlap with page 1.
  assert.equal(page2.body.data.messages[0].content, "msg-0");
  assert.equal(page2.body.data.messages[4].content, "msg-4");
});

test("F-02: widget's GET conversation messages has the same fix", async () => {
  const { propertyId, tenantId, visitorToken, visitorIdStr } = await setupTenantPropertyVisitor();

  const Visitor = require("../src/models/Visitor");
  const Conversation = require("../src/models/Conversation");
  const Message = require("../src/models/Message");

  const visitor = await Visitor.findOne({ visitorId: visitorIdStr });
  const conversation = await Conversation.create({
    visitorId: visitor._id,
    propertyId,
    tenantId,
    status: "open",
    subject: "widget pagination test",
  });

  const base = Date.now() - 1000 * 60 * 60;
  for (let i = 0; i < 55; i++) {
    await Message.create({
      conversationId: conversation._id,
      tenantId,
      senderId: visitor.visitorId,
      senderType: "visitor",
      type: "text",
      content: `wmsg-${i}`,
      createdAt: new Date(base + i * 1000),
    });
  }

  const page1 = await request(app)
    .get(`/api/v1/widget/conversations/${conversation._id}/messages?page=1&limit=50`)
    .set("Authorization", `Bearer ${visitorToken}`);

  assert.equal(page1.status, 200);
  assert.equal(page1.body.data.messages.length, 50);
  assert.equal(page1.body.data.messages[0].content, "wmsg-5");
  assert.equal(page1.body.data.messages[49].content, "wmsg-54");
});

// ─── F-01 — no duplicate message:new for an agent in both rooms ────────────

test("F-01: an agent with the conversation open receives message:new exactly once per visitor message", async () => {
  const { tenantToken, tenantId, propertyId, visitorToken, visitorIdStr } =
    await setupTenantPropertyVisitor();

  const Visitor = require("../src/models/Visitor");
  const Conversation = require("../src/models/Conversation");

  const visitor = await Visitor.findOne({ visitorId: visitorIdStr });
  const conversation = await Conversation.create({
    visitorId: visitor._id,
    propertyId,
    tenantId,
    status: "open",
    subject: "dedup test",
  });

  const agentSocket = Client(`http://[::1]:${serverPort()}`, {
    auth: { token: tenantToken }, // tenant token — socket auth resolves the owner Agent
    transports: ["websocket"],
    reconnection: false,
  });

  const received = [];
  agentSocket.on("message:new", (data) => received.push(data));

  await new Promise((resolve, reject) => {
    agentSocket.on("connect", resolve);
    agentSocket.on("connect_error", (err) => reject(new Error(`agent connect failed: ${err.message}`)));
    setTimeout(() => reject(new Error("agent connect timeout")), 5000);
  });

  // Join BOTH the tenant room (agent:join) and the specific conversation room
  // (agent:join_conversation) — exactly the state that triggered the F-01
  // double-delivery for any agent actively viewing a conversation.
  agentSocket.emit("agent:join");
  await new Promise((resolve) => agentSocket.once("agent:joined", resolve));
  agentSocket.emit("agent:join_conversation", { conversationId: conversation._id.toString() });
  await new Promise((resolve) => agentSocket.once("agent:conversation_joined", resolve));

  // Visitor sends a message via the REST fallback (same code path a real
  // visitor's offline/fallback send would take, and it uses the same
  // getIO()-based emit as the socket path's controller-level fix).
  const sendRes = await request(app)
    .post("/api/v1/messages")
    .set("Authorization", `Bearer ${visitorToken}`)
    .send({ conversationId: conversation._id.toString(), content: "hello from visitor" });
  assert.equal(sendRes.status, 201);

  // Give the event loop a moment to deliver any (including erroneous extra)
  // socket events before asserting the count.
  await new Promise((resolve) => setTimeout(resolve, 500));

  agentSocket.disconnect();
  // Let the server's own async disconnect handler (Agent.findByIdAndUpdate,
  // presence broadcast) finish before test.after tears down the Mongo
  // connection out from under it — otherwise it logs a harmless but noisy
  // "Client must be connected" error from a query that started just as the
  // connection closed.
  await new Promise((resolve) => setTimeout(resolve, 200));

  assert.equal(
    received.length,
    1,
    `expected exactly 1 message:new delivery to an agent joined to both rooms, got ${received.length}`
  );
  assert.equal(received[0].message.content, "hello from visitor");
});

// ─── agent:close — conditional transition (@bevingh/fulfillment) ────────────

test("agent:close closes an open conversation once; re-closing is a no-op (closedAt kept, no re-broadcast); another tenant can't close it", async () => {
  const { tenantToken, tenantId, propertyId, visitorIdStr } = await setupTenantPropertyVisitor();
  const Visitor = require("../src/models/Visitor");
  const Conversation = require("../src/models/Conversation");
  const visitor = await Visitor.findOne({ visitorId: visitorIdStr });
  const convo = await Conversation.create({ visitorId: visitor._id, propertyId, tenantId, status: "open", subject: "close test" });
  const conversationId = String(convo._id);

  const connectAgent = (token) => new Promise((resolve, reject) => {
    const s = Client(`http://[::1]:${serverPort()}`, { auth: { token }, transports: ["websocket"], reconnection: false });
    s.on("connect", () => resolve(s));
    s.on("connect_error", reject);
  });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // A different tenant tries first: nothing changes.
  const other = await setupTenantPropertyVisitor();
  const intruder = await connectAgent(other.tenantToken);
  intruder.emit("agent:close", { conversationId });
  await sleep(300);
  assert.equal((await Conversation.findById(conversationId)).status, "open", "another tenant can't close it");
  intruder.close();

  const agent = await connectAgent(tenantToken);
  const updates = [];
  agent.on("conversation:updated", (e) => { if (e.conversationId === conversationId) updates.push(e); });
  agent.emit("agent:join"); // what the app does on load: joins the tenant room
  await sleep(200);

  agent.emit("agent:close", { conversationId });
  await sleep(300);
  const closed = await Conversation.findById(conversationId);
  assert.equal(closed.status, "closed");
  assert.ok(closed.closedAt, "closedAt set");
  assert.equal(updates.length, 1, "one conversation:updated broadcast");

  await sleep(20);
  agent.emit("agent:close", { conversationId });
  agent.emit("agent:close", { conversationId });
  await sleep(300);
  const after = await Conversation.findById(conversationId);
  assert.equal(after.closedAt.getTime(), closed.closedAt.getTime(), "re-close must not overwrite closedAt");
  assert.equal(updates.length, 1, "re-close must not re-broadcast");
  agent.close();
  await sleep(200); // let the server's disconnect handler finish before Mongo is torn down
});
