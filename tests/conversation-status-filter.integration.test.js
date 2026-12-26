/**
 * GET /api/v1/conversations?status=... also accepts a comma-separated list
 * (e.g. "pending,open") so the client's merged "Inbox" view (everything not
 * yet closed) is one paginated query instead of two separate fetches merged
 * client-side. Run with: npm test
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

const TEST_PORT = 58750;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-statusfilter";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-statusfilter";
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

let mongod, app, request, mongoose, Conversation, Visitor;

test.before(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_statusfilter_test");
  ({ app } = require(path.join(__dirname, "..", "server.js")));
  request = require("supertest");
  mongoose = require("mongoose");
  Conversation = require("../src/models/Conversation");
  Visitor = require("../src/models/Visitor");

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

async function makeConversation(tenantId, propertyId, status) {
  const visitor = await Visitor.create({
    tenantId, propertyId,
    visitorId: `v-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  });
  return Conversation.create({ visitorId: visitor._id, propertyId, tenantId, status, subject: status });
}

test("status=pending,open returns both, in one page, and excludes closed", async () => {
  const { token, tenantId, propertyId } = await registerTenantWithProperty();
  await makeConversation(tenantId, propertyId, "pending");
  await makeConversation(tenantId, propertyId, "open");
  await makeConversation(tenantId, propertyId, "closed");

  const res = await request(app)
    .get("/api/v1/conversations?status=pending,open")
    .set("Authorization", `Bearer ${token}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const statuses = res.body.data.conversations.map((c) => c.status).sort();
  assert.deepEqual(statuses, ["open", "pending"]);
  assert.equal(res.body.data.pagination.total, 2);
});

test("a single status still works exactly as before (no regression)", async () => {
  const { token, tenantId, propertyId } = await registerTenantWithProperty();
  await makeConversation(tenantId, propertyId, "pending");
  await makeConversation(tenantId, propertyId, "closed");

  const res = await request(app)
    .get("/api/v1/conversations?status=closed")
    .set("Authorization", `Bearer ${token}`);
  assert.equal(res.body.data.conversations.length, 1);
  assert.equal(res.body.data.conversations[0].status, "closed");
});

test("garbage in a status list is dropped, not passed through to the query", async () => {
  const { token, tenantId, propertyId } = await registerTenantWithProperty();
  await makeConversation(tenantId, propertyId, "pending");
  await makeConversation(tenantId, propertyId, "open");

  const res = await request(app)
    .get("/api/v1/conversations?status=pending,not-a-real-status,open")
    .set("Authorization", `Bearer ${token}`);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.pagination.total, 2, "the invalid token must not make the $in match nothing or everything");
});
