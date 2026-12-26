/**
 * GET /api/v1/agents/me/badge-count — the total conversations tenant-wide
 * still awaiting a reply, used by the client to correct the OS app icon
 * badge right after reading a conversation in-app (no push arrives for
 * that). Agents don't have per-agent inboxes (F-22 is an assignment guard,
 * not a visibility filter), so this is one number per tenant, same for
 * every agent. Run with: npm test
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

let MongoMemoryServer;
try {
  ({ MongoMemoryServer } = require("mongodb-memory-server"));
} catch {
  console.error("mongodb-memory-server not installed — run `npm install` first.");
  process.exit(1);
}

const TEST_PORT = 58749;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-badge";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-badge";
process.env.JWT_ACCESS_EXPIRES = "15m";
process.env.JWT_REFRESH_EXPIRES = "7d";
process.env.APP_URL = `http://localhost:${TEST_PORT}`;
process.env.APP_NAME = "ChatFlow";
process.env.EMAIL_SERVICE_URL = "http://127.0.0.1:1";
process.env.EMAIL_API_KEY = "test";
process.env.TRUST_PROXY = "loopback";
process.env.RATE_LIMIT_AUTH_WINDOW_MS = "60000";
process.env.RATE_LIMIT_AUTH_MAX = "1000";
process.env.RATE_LIMIT_GENERAL_WINDOW_MS = "60000";
process.env.RATE_LIMIT_GENERAL_MAX = "1000";

let mongod, app, request, mongoose, generateAccessToken, Conversation, Visitor, Property;

test.before(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_badge_test");
  ({ app } = require(path.join(__dirname, "..", "server.js")));
  request = require("supertest");
  mongoose = require("mongoose");
  ({ generateAccessToken } = require(path.join(__dirname, "..", "src", "utils", "jwt")));
  Conversation = require("../src/models/Conversation");
  Visitor = require("../src/models/Visitor");
  Property = require("../src/models/Property");

  await new Promise((resolve, reject) => {
    if (mongoose.connection.readyState === 1) return resolve();
    mongoose.connection.once("connected", resolve);
    mongoose.connection.once("error", reject);
    setTimeout(() => reject(new Error("Mongo connection timed out")), 15000);
  });
  await new Promise((r) => setTimeout(r, 300));
});

test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
  setImmediate(() => process.exit(0));
});

async function registerTenantWithProperty() {
  const email = `own-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const reg = await request(app)
    .post("/api/v1/auth/register")
    .send({ name: "Owner", email, password: "correcthorse1" });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  const token = reg.body.data.accessToken;
  const tenantId = reg.body.data.tenant._id;
  const pr = await request(app)
    .post("/api/v1/properties")
    .set("Authorization", `Bearer ${token}`)
    .send({ name: "Shop" });
  return { token, tenantId, propertyId: pr.body.data.property._id };
}

async function createActiveAgent(tenantId) {
  const Agent = require("../src/models/Agent");
  const agent = await Agent.create({
    tenantId,
    name: "Kofi",
    email: `kofi-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`,
    role: "agent",
    status: "active",
  });
  const token = generateAccessToken({ id: agent._id.toString(), tokenVersion: 0, type: "agent" });
  return { agent, token };
}

async function makeConversation(tenantId, propertyId, { status = "pending", unreadByAgent = 1 } = {}) {
  const visitor = await Visitor.create({
    tenantId, propertyId,
    visitorId: `v-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  });
  return Conversation.create({
    visitorId: visitor._id, propertyId, tenantId, status, unreadByAgent,
    subject: "hi",
  });
}

const badgeCount = (token) =>
  request(app).get("/api/v1/agents/me/badge-count").set("Authorization", `Bearer ${token}`);

test("badge count is 0 for a tenant with no conversations", async () => {
  const { token } = await registerTenantWithProperty();
  const res = await badgeCount(token);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.count, 0);
});

test("badge count only counts pending/open conversations with something unread — closed and already-read ones don't count", async () => {
  const { token, tenantId, propertyId } = await registerTenantWithProperty();
  await makeConversation(tenantId, propertyId, { status: "pending", unreadByAgent: 1 });
  await makeConversation(tenantId, propertyId, { status: "open", unreadByAgent: 2 });
  await makeConversation(tenantId, propertyId, { status: "open", unreadByAgent: 0 }); // already read
  await makeConversation(tenantId, propertyId, { status: "closed", unreadByAgent: 1 }); // closed

  const res = await badgeCount(token);
  assert.equal(res.body.data.count, 2, "only the two pending/open unread conversations should count");
});

test("badge count is the SAME for every agent of the tenant — it's a tenant-wide inbox total, not per-agent", async () => {
  const { token: ownerToken, tenantId, propertyId } = await registerTenantWithProperty();
  const { token: agentToken } = await createActiveAgent(tenantId);
  await makeConversation(tenantId, propertyId, { status: "pending", unreadByAgent: 1 });

  const ownerRes = await badgeCount(ownerToken);
  const agentRes = await badgeCount(agentToken);
  assert.equal(ownerRes.body.data.count, 1);
  assert.equal(agentRes.body.data.count, 1);
});

test("reading a conversation (which zeroes its unreadByAgent) drops it out of the badge count", async () => {
  const { token, tenantId, propertyId } = await registerTenantWithProperty();
  const convo = await makeConversation(tenantId, propertyId, { status: "open", unreadByAgent: 3 });

  assert.equal((await badgeCount(token)).body.data.count, 1);

  // GET .../messages is what marks a conversation read server-side.
  const read = await request(app)
    .get(`/api/v1/conversations/${convo._id}/messages`)
    .set("Authorization", `Bearer ${token}`);
  assert.equal(read.status, 200, JSON.stringify(read.body));

  assert.equal((await badgeCount(token)).body.data.count, 0);
});

test("badge count is scoped to the tenant — another tenant's unread conversations never leak in", async () => {
  const { token, tenantId, propertyId } = await registerTenantWithProperty();
  const other = await registerTenantWithProperty();
  await makeConversation(other.tenantId, other.propertyId, { status: "pending", unreadByAgent: 5 });

  assert.equal((await badgeCount(token)).body.data.count, 0);
});
