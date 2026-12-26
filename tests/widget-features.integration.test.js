/**
 * Regression coverage for the widget feature set built in
 * AUDIT_2026-09-21.md §7 (F-14 end-chat, F-15 report-an-issue, F-16
 * multi-conversation support):
 *
 *   - A visitor can have more than one simultaneous pending/open
 *     conversation for the same property (F-16's premise — nothing in the
 *     backend actually prevented this; the limitation was entirely in the
 *     widget's single-conversation-slot UI, now rebuilt).
 *   - visitor:close (new) lets a visitor end their own conversation, mirrors
 *     agent:close, and is rejected for a conversation that isn't theirs.
 *   - POST /widget/report (new) accepts a visitor's issue report.
 *
 * Same infra pattern as messaging.integration.test.js.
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

const TEST_PORT = 58735;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-widget";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-widget";
process.env.JWT_ACCESS_EXPIRES = "15m";
process.env.JWT_REFRESH_EXPIRES = "7d";
process.env.APP_URL = `http://localhost:${TEST_PORT}`;
process.env.APP_NAME = "ChatFlow";
process.env.EMAIL_SERVICE_URL = "http://127.0.0.1:1"; // deliberately unreachable — fire-and-forget
process.env.EMAIL_API_KEY = "test";
process.env.TRUST_PROXY = "loopback";
process.env.RATE_LIMIT_AUTH_WINDOW_MS = "60000";
process.env.RATE_LIMIT_AUTH_MAX = "1000";
process.env.RATE_LIMIT_GENERAL_WINDOW_MS = "60000";
process.env.RATE_LIMIT_GENERAL_MAX = "1000";

let mongod;
let app;
let request;
let mongoose;
let Client;

test.before(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_widget_test");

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

  await new Promise((resolve) => setTimeout(resolve, 300));
});

test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
  setImmediate(() => process.exit(0));
});

async function setupTenantPropertyVisitor() {
  const email = `owner-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const registerRes = await request(app)
    .post("/api/v1/auth/register")
    .send({ name: "Widget Test Owner", email, password: "correcthorse1" });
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

// ─── F-16 — a visitor can have more than one active conversation ───────────

test("F-16: a visitor can have two simultaneous pending conversations on the same property", async () => {
  const { tenantId, propertyId, visitorIdStr, visitorToken } = await setupTenantPropertyVisitor();

  const Visitor = require("../src/models/Visitor");
  const Conversation = require("../src/models/Conversation");
  const visitor = await Visitor.findOne({ visitorId: visitorIdStr });

  const convoA = await Conversation.create({
    visitorId: visitor._id, propertyId, tenantId, status: "pending", subject: "First topic",
  });
  const convoB = await Conversation.create({
    visitorId: visitor._id, propertyId, tenantId, status: "open", subject: "Second topic",
  });

  assert.notEqual(convoA._id.toString(), convoB._id.toString());

  const listRes = await request(app)
    .get("/api/v1/widget/conversations")
    .set("Authorization", `Bearer ${(await setupTokenFor(visitor, propertyId, visitorToken))}`);
  // (a re-issued token for the same visitor+property — see helper)
  assert.equal(listRes.status, 200);
  const ids = listRes.body.data.conversations.map((c) => c._id.toString());
  assert.ok(ids.includes(convoA._id.toString()), "list should include the first conversation");
  assert.ok(ids.includes(convoB._id.toString()), "list should include the second conversation");
});

// Re-mints a visitor token for an already-registered visitor by re-hitting
// POST /widget/visitor WITH the visitor's current token — mirrors how the widget
// resumes identity across page loads. (A bare visitorId is deliberately not
// enough any more: see tests/visitor-security.integration.test.js.)
async function setupTokenFor(visitor, propertyId, currentToken) {
  const Property = require("../src/models/Property");
  const property = await Property.findById(propertyId).select("widgetId");
  const res = await request(app)
    .post("/api/v1/widget/visitor")
    .set("Authorization", `Bearer ${currentToken}`)
    .send({ widgetId: property.widgetId, visitorId: visitor.visitorId });
  return res.body.data.visitorToken;
}

// ─── F-14 — visitor:close ───────────────────────────────────────────────────

test("F-14: visitor:close ends the visitor's own conversation and broadcasts conversation:closed", async () => {
  const { tenantId, propertyId, visitorToken, visitorIdStr } = await setupTenantPropertyVisitor();

  const Visitor = require("../src/models/Visitor");
  const Conversation = require("../src/models/Conversation");
  const visitor = await Visitor.findOne({ visitorId: visitorIdStr });
  const convo = await Conversation.create({
    visitorId: visitor._id, propertyId, tenantId, status: "open", subject: "to be closed",
  });

  const visitorSocket = Client(`http://[::1]:${serverPort()}`, {
    auth: { token: visitorToken },
    transports: ["websocket"],
    reconnection: false,
  });

  const closedEvents = [];
  visitorSocket.on("conversation:closed", (data) => closedEvents.push(data));

  await new Promise((resolve, reject) => {
    visitorSocket.on("connect", resolve);
    visitorSocket.on("connect_error", (err) => reject(new Error(err.message)));
    setTimeout(() => reject(new Error("visitor connect timeout")), 5000);
  });

  visitorSocket.emit("visitor:join", { conversationId: convo._id.toString() });
  await new Promise((resolve) => visitorSocket.once("visitor:joined", resolve));

  visitorSocket.emit("visitor:close", { conversationId: convo._id.toString() });
  await new Promise((resolve) => setTimeout(resolve, 400));

  visitorSocket.disconnect();
  await new Promise((resolve) => setTimeout(resolve, 150));

  assert.equal(closedEvents.length, 1);
  assert.equal(closedEvents[0].conversationId, convo._id.toString());
  assert.equal(closedEvents[0].closedBy, "visitor");

  const updated = await Conversation.findById(convo._id);
  assert.equal(updated.status, "closed");
  assert.ok(updated.closedAt);
});

test("F-14: visitor:close is a no-op for a conversation that isn't the visitor's own", async () => {
  const setupA = await setupTenantPropertyVisitor();
  const setupB = await setupTenantPropertyVisitor();

  const Visitor = require("../src/models/Visitor");
  const Conversation = require("../src/models/Conversation");
  const visitorA = await Visitor.findOne({ visitorId: setupA.visitorIdStr });
  const convoOfB = await Conversation.create({
    visitorId: (await Visitor.findOne({ visitorId: setupB.visitorIdStr }))._id,
    propertyId: setupB.propertyId,
    tenantId: setupB.tenantId,
    status: "open",
    subject: "belongs to visitor B",
  });

  const socketA = Client(`http://[::1]:${serverPort()}`, {
    auth: { token: setupA.visitorToken },
    transports: ["websocket"],
    reconnection: false,
  });
  await new Promise((resolve, reject) => {
    socketA.on("connect", resolve);
    socketA.on("connect_error", (err) => reject(new Error(err.message)));
    setTimeout(() => reject(new Error("connect timeout")), 5000);
  });

  socketA.emit("visitor:close", { conversationId: convoOfB._id.toString() });
  await new Promise((resolve) => setTimeout(resolve, 300));
  socketA.disconnect();
  await new Promise((resolve) => setTimeout(resolve, 150));

  const stillOpen = await Conversation.findById(convoOfB._id);
  assert.equal(stillOpen.status, "open", "a visitor must not be able to close another visitor's conversation");
});

// ─── F-15 — report an issue ─────────────────────────────────────────────────

test("F-15: POST /widget/report accepts a visitor's issue report", async () => {
  const { tenantId, propertyId, visitorToken, visitorIdStr } = await setupTenantPropertyVisitor();

  const Visitor = require("../src/models/Visitor");
  const Conversation = require("../src/models/Conversation");
  const visitor = await Visitor.findOne({ visitorId: visitorIdStr });
  const convo = await Conversation.create({
    visitorId: visitor._id, propertyId, tenantId, status: "open", subject: "context for the report",
  });

  const res = await request(app)
    .post("/api/v1/widget/report")
    .set("Authorization", `Bearer ${visitorToken}`)
    .send({ message: "The agent never replied.", conversationId: convo._id.toString() });

  assert.equal(res.status, 200);
  assert.equal(res.body.status, "success");
});

test("F-15: POST /widget/report rejects an empty message", async () => {
  const { visitorToken } = await setupTenantPropertyVisitor();

  const res = await request(app)
    .post("/api/v1/widget/report")
    .set("Authorization", `Bearer ${visitorToken}`)
    .send({ message: "   " });

  assert.equal(res.status, 400);
});

// ─── F-20 — pre-chat identity capture: metadata merge + sanitisation ────────

test("F-20: re-registering an existing visitor merges name/email into metadata", async () => {
  const { widgetId, visitorIdStr } = await setupTenantPropertyVisitor();

  const res = await request(app)
    .post("/api/v1/widget/visitor")
    .send({ widgetId, visitorId: visitorIdStr, metadata: { name: "  Ama Mensah ", email: "ama@example.test" } });

  assert.equal(res.status, 200);
  assert.equal(res.body.data.visitor.metadata.name, "Ama Mensah");
  assert.equal(res.body.data.visitor.metadata.email, "ama@example.test");
});

test("F-20: invalid email, non-string and oversize metadata are dropped/clamped", async () => {
  const { widgetId, visitorIdStr } = await setupTenantPropertyVisitor();

  const res = await request(app)
    .post("/api/v1/widget/visitor")
    .send({
      widgetId,
      visitorId: visitorIdStr,
      metadata: { name: "x".repeat(500), email: "not-an-email", phone: { $ne: null } },
    });

  assert.equal(res.status, 200);
  const md = res.body.data.visitor.metadata;
  assert.equal(md.name.length, 100);
  assert.ok(!md.email, "invalid email must not be stored");
  assert.ok(!md.phone, "non-string phone must not be stored");
});

// ─── identity update + inbox label ──────────────────────────────────────────

test("identity: a token-holding visitor named \"Visitor\" gets the real name/email; a later anonymous load keeps them; the placeholder is never stored", async () => {
  const { widgetId, visitorIdStr, visitorToken } = await setupTenantPropertyVisitor();
  const Visitor = require("../src/models/Visitor");
  await Visitor.updateOne({ visitorId: visitorIdStr }, { $set: { "metadata.name": "Visitor" } }); // legacy row
  const auth = { Authorization: `Bearer ${visitorToken}` };

  // placeholder name from an embed: ignored, email still stored
  let res = await request(app).post("/api/v1/widget/visitor").set(auth).send({ widgetId, metadata: { name: "Visitor", email: "ama@example.test" } });
  assert.equal(res.body.data.visitor.visitorId, visitorIdStr, "same visitor, not a new one");
  assert.equal(res.body.data.visitor.metadata.email, "ama@example.test");
  assert.notEqual((await Visitor.findOne({ visitorId: visitorIdStr })).metadata.name, "Ama Mensah");

  res = await request(app).post("/api/v1/widget/visitor").set(auth).send({ widgetId, metadata: { name: "Ama Mensah", email: "ama@example.test" } });
  assert.equal(res.body.data.visitor.visitorId, visitorIdStr);
  assert.equal(res.body.data.visitor.metadata.name, "Ama Mensah");

  // anonymous load afterwards: nothing is blanked or downgraded
  res = await request(app).post("/api/v1/widget/visitor").set(auth).send({ widgetId });
  assert.equal(res.body.data.visitor.metadata.name, "Ama Mensah");
  assert.equal(res.body.data.visitor.metadata.email, "ama@example.test");
  res = await request(app).post("/api/v1/widget/visitor").set(auth).send({ widgetId, metadata: { name: "Visitor" } });
  assert.equal(res.body.data.visitor.metadata.name, "Ama Mensah", "the placeholder never overwrites a real name");
});

test("identity: another visitor's id without a valid token cannot change that visitor", async () => {
  const { widgetId, visitorIdStr } = await setupTenantPropertyVisitor();
  const Visitor = require("../src/models/Visitor");
  await Visitor.updateOne({ visitorId: visitorIdStr }, { $set: { "metadata.name": "Real Person" } });
  const res = await request(app).post("/api/v1/widget/visitor").send({ widgetId, visitorId: visitorIdStr, metadata: { name: "Mallory", email: "m@example.test" } });
  assert.notEqual(res.body.data.visitor.visitorId, visitorIdStr, "no token: a brand-new visitor, not the victim");
  const v = await Visitor.findOne({ visitorId: visitorIdStr });
  assert.equal(v.metadata.name, "Real Person");
  assert.ok(!v.metadata.email);
});

test("inbox label: name, then email, then phone, else Anonymous visitor + short id; never the bare word Visitor", () => {
  const { visitorLabel } = require("../src/utils/visitorLabel");
  assert.equal(visitorLabel({ visitorId: "v_abc12345", metadata: { name: "Ama Mensah", email: "a@x.test" } }), "Ama Mensah");
  assert.equal(visitorLabel({ visitorId: "v_abc12345", metadata: { name: "Visitor", email: "a@x.test" } }), "a@x.test");
  assert.equal(visitorLabel({ visitorId: "v_abc12345", metadata: { name: " visitor ", phone: "0244000000" } }), "0244000000");
  assert.equal(visitorLabel({ visitorId: "v_abc12345", metadata: { name: "Visitor" } }), "Anonymous visitor 2345");
  assert.equal(visitorLabel({ visitorId: "v_abc12345", metadata: {} }), "Anonymous visitor 2345");
  assert.equal(visitorLabel(null), "Anonymous visitor");
});

test("domain restriction: the saved list is validated, normalised, and enforced on the widget", async () => {
  const { tenantToken, tenantId, propertyId, widgetId } = await setupTenantPropertyVisitor();
  const auth = { Authorization: `Bearer ${tenantToken}` };
  const save = (settings) => request(app).put(`/api/v1/properties/${propertyId}`).set(auth).send({ settings });

  assert.equal((await save({ allowedDomains: ["shop.example.test"] })).status, 403, "Pro only");
  await require("../src/models/Tenant").findByIdAndUpdate(tenantId, { plan: "pro", planExpiresAt: new Date(Date.now() + 86400000) });

  const bad = await save({ allowedDomains: ["ok.example.test", "*.vercel.app"] });
  assert.equal(bad.status, 400);
  assert.match(bad.body.message, /\*\.vercel\.app/);

  const ok = await save({ domainRestrictionEnabled: true, allowedDomains: ["https://Shop.Example.test/x", "*.preview.example.test"] });
  assert.equal(ok.status, 200, ok.text);
  assert.deepEqual(ok.body.data.property.settings.allowedDomains, ["shop.example.test", "*.preview.example.test"]);
  const list = await request(app).get("/api/v1/properties").set(auth);
  assert.equal(list.body.data.properties.find((p) => p._id === propertyId).settings.allowedDomains.length, 2);

  const visit = (origin) => request(app).post("/api/v1/widget/visitor").set("Origin", origin).send({ widgetId });
  assert.equal((await visit("https://shop.example.test")).status, 200);
  assert.equal((await visit("https://a.preview.example.test")).status, 200);
  assert.equal((await visit("https://evil.test")).status, 401);
});

test("widget history: the messages endpoint reports the conversation status, so a reload can restore closed state", async () => {
  const { tenantId, propertyId, visitorIdStr, visitorToken } = await setupTenantPropertyVisitor();
  const Visitor = require("../src/models/Visitor");
  const Conversation = require("../src/models/Conversation");
  const Message = require("../src/models/Message");
  const visitor = await Visitor.findOne({ visitorId: visitorIdStr });
  const convo = await Conversation.create({ visitorId: visitor._id, propertyId, tenantId, status: "closed", subject: "done" });
  await Message.create({
    conversationId: convo._id, tenantId, senderId: "system", senderType: "agent", type: "text", content: "hi",
    reactions: [{ emoji: "👍", agentId: "system" }],
    replyTo: { messageId: convo._id, senderType: "visitor", type: "text", content: "quoted" },
  });
  const token = await setupTokenFor(visitor, propertyId, visitorToken);
  const res = await request(app).get(`/api/v1/widget/conversations/${convo._id}/messages`).set("Authorization", `Bearer ${token}`);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.conversation.status, "closed");
  assert.equal(res.body.data.conversation.id, String(convo._id));
  // the widget renders these two, so the endpoint must keep returning them
  assert.equal(res.body.data.messages[0].reactions[0].emoji, "👍");
  assert.equal(res.body.data.messages[0].replyTo.content, "quoted");
});
