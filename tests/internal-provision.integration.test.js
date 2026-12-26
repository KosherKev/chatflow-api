/**
 * GET /api/v1/agents/me/internal-provision — the total conversations tenant-wide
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

const TEST_PORT = 58761;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-prov";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-prov";
process.env.JWT_ACCESS_EXPIRES = "15m";
process.env.JWT_REFRESH_EXPIRES = "7d";
process.env.APP_URL = `http://localhost:${TEST_PORT}`;
process.env.APP_NAME = "ChatFlow";
process.env.EMAIL_SERVICE_URL = "http://127.0.0.1:1";
process.env.EMAIL_API_KEY = "test";
process.env.TRUST_PROXY = "loopback";
process.env.INTERNAL_API_SECRET = "internal-secret-for-tests-1234";
process.env.RATE_LIMIT_AUTH_WINDOW_MS = "60000";
process.env.RATE_LIMIT_AUTH_MAX = "1000";
process.env.RATE_LIMIT_GENERAL_WINDOW_MS = "60000";
process.env.RATE_LIMIT_GENERAL_MAX = "1000";

let mongod, app, request, mongoose, Tenant, Agent;
const SECRET = process.env.INTERNAL_API_SECRET;

test.before(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_provision_test");
  ({ app } = require(path.join(__dirname, "..", "server.js")));
  request = require("supertest");
  mongoose = require("mongoose");
  Tenant = require("../src/models/Tenant");
  Agent = require("../src/models/Agent");
  await mongoose.connection.asPromise();
});

test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
  setImmediate(() => process.exit(0));
});

const provision = (body, secret = SECRET) => {
  const r = request(app).post("/api/v1/internal/provision-tenant").send(body);
  return secret === null ? r : r.set("X-Internal-Secret", secret);
};

test("rejects a missing or wrong shared secret", async () => {
  assert.equal((await provision({ email: "a@x.test", name: "A" }, null)).status, 401);
  assert.equal((await provision({ email: "a@x.test", name: "A" }, "wrong")).status, 401);
  assert.equal(await Tenant.countDocuments({ email: "a@x.test" }), 0);
});

test("creates a tenant plus owner agent, and the account cannot be logged into with a guessed password", async () => {
  const res = await provision({ email: "New@X.test", name: "New Owner" });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.created, true);
  const tenant = await Tenant.findOne({ email: "new@x.test" });
  assert.ok(tenant, "email is lower-cased");
  assert.equal(tenant.plan, "free");
  const agent = await Agent.findOne({ email: "new@x.test" });
  assert.equal(agent.role, "owner");
  assert.equal(String(agent.tenantId), String(tenant._id));
  const login = await request(app).post("/api/v1/auth/login").send({ email: "new@x.test", password: "password123" });
  assert.equal(login.status, 401);
});

test("the provisioned owner can sign in through the federated handoff", async () => {
  await provision({ email: "sso@x.test", name: "Sso Owner" });
  const tok = await request(app).post("/api/v1/internal/federated-token").set("X-Internal-Secret", SECRET).send({ tenantEmail: "sso@x.test" });
  assert.equal(tok.status, 200);
  const ex = await request(app).post("/api/v1/auth/sso-exchange").send({ code: tok.body.data.code });
  assert.equal(ex.status, 200);
  assert.equal(ex.body.data.userType, "tenant");
  assert.ok(ex.body.data.accessToken);
});

test("is idempotent and never touches an existing account", async () => {
  await provision({ email: "dup@x.test", name: "First" });
  const before = await Tenant.findOne({ email: "dup@x.test" }).select("+password");
  const again = await provision({ email: "dup@x.test", name: "Second" });
  assert.equal(again.status, 200);
  assert.equal(again.body.data.created, false);
  const after = await Tenant.findOne({ email: "dup@x.test" }).select("+password");
  assert.equal(after.name, "First");
  assert.equal(after.password, before.password);
  assert.equal(await Tenant.countDocuments({ email: "dup@x.test" }), 1);
});

test("an email that already belongs to an invited agent is not given a second account", async () => {
  await provision({ email: "boss@x.test", name: "Boss" });
  const boss = await Tenant.findOne({ email: "boss@x.test" });
  await Agent.create({ tenantId: boss._id, name: "Helper", email: "helper@x.test", role: "agent", status: "active" });
  const res = await provision({ email: "helper@x.test", name: "Helper" });
  assert.equal(res.body.data.created, false);
  assert.equal(await Tenant.countDocuments({ email: "helper@x.test" }), 0);
});

test("concurrent provisioning of one email yields exactly one account", async () => {
  const results = await Promise.all(Array.from({ length: 5 }, () => provision({ email: "race@x.test", name: "Race" })));
  assert.ok(results.every((r) => r.status === 200));
  assert.equal(results.filter((r) => r.body.data.created).length, 1);
  assert.equal(await Tenant.countDocuments({ email: "race@x.test" }), 1);
  assert.equal(await Agent.countDocuments({ email: "race@x.test" }), 1);
});

test("validates input", async () => {
  assert.equal((await provision({ email: "not-an-email", name: "X" })).status, 400);
  assert.equal((await provision({ email: "v@x.test", name: "  " })).status, 400);
  assert.equal((await provision({ email: "v@x.test" })).status, 400);
});
