/**
 * Agent ↔ Property scoping (audit F-22, Pro): a scoped agent can be viewed
 * anywhere but only ASSIGNED to their properties, with a visible reason.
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

const TEST_PORT = 58736;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-scope";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-scope";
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

let mongod, app, request, mongoose, Client;

test.before(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_agent_scope_test");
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
  await new Promise((r) => setTimeout(r, 300));
});

test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
  setImmediate(() => process.exit(0));
});

// Tenant with two properties, one scoped-candidate agent and a conversation on each.
async function setup({ pro }) {
  const Tenant = require("../src/models/Tenant");
  const Agent = require("../src/models/Agent");
  const Conversation = require("../src/models/Conversation");
  const Visitor = require("../src/models/Visitor");

  const email = `own-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const reg = await request(app).post("/api/v1/auth/register").send({ name: "Owner", email, password: "correcthorse1" });
  const token = reg.body.data.accessToken;
  const tenantId = reg.body.data.tenant._id;
  if (pro) await Tenant.findByIdAndUpdate(tenantId, { plan: "pro" });

  const mk = async (name) => {
    const r = await request(app).post("/api/v1/properties").set("Authorization", `Bearer ${token}`).send({ name });
    return r.body.data.property;
  };
  const propA = await mk("Alpha Site");
  // Free plan caps at 1 property — create the second directly.
  let propB;
  if (pro) propB = await mk("Beta Site");
  else {
    const Property = require("../src/models/Property");
    propB = await Property.create({ tenantId, name: "Beta Site" });
  }

  const agent = await Agent.create({ tenantId, name: "Kofi", email: `kofi-${Date.now()}@example.test`, role: "agent", status: "active" });

  const conv = async (p) => {
    const v = await Visitor.create({ visitorId: `v_${Math.random().toString(36).slice(2)}`, propertyId: p._id, tenantId });
    return Conversation.create({ visitorId: v._id, propertyId: p._id, tenantId, status: "pending", subject: "s" });
  };
  return { token, tenantId, propA, propB, agent, convA: await conv(propA), convB: await conv(propB) };
}

const scope = (token, agentId, propertyIds) =>
  request(app).put(`/api/v1/agents/${agentId}/properties`).set("Authorization", `Bearer ${token}`).send({ propertyIds });

const assign = (token, convId, agentId, force) =>
  request(app).put(`/api/v1/conversations/${convId}/assign`).set("Authorization", `Bearer ${token}`).send({ agentId: String(agentId), force });

test("F-22: setting an agent's property scope requires the Pro plan", async () => {
  const { token, agent, propA } = await setup({ pro: false });
  const res = await scope(token, agent._id, [propA._id]);
  assert.equal(res.status, 403);
});

test("F-22: scoped agent can be assigned in-scope but is blocked, with a visible reason, out of scope", async () => {
  const { token, agent, propA, convA, convB } = await setup({ pro: true });
  const set = await scope(token, agent._id, [propA._id]);
  assert.equal(set.status, 200);
  assert.deepEqual(set.body.data.agent.propertyIds, [propA._id]);

  const ok = await assign(token, convA._id, agent._id);
  assert.equal(ok.status, 200);

  const blocked = await assign(token, convB._id, agent._id);
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.code, "AGENT_NOT_SCOPED_TO_PROPERTY");
  assert.match(blocked.body.message, /Kofi isn't assigned to Beta Site/);
  assert.match(blocked.body.message, /Alpha Site/);
});

test("F-22: an unscoped agent (empty propertyIds) can be assigned anywhere", async () => {
  const { token, agent, convB } = await setup({ pro: true });
  const res = await assign(token, convB._id, agent._id);
  assert.equal(res.status, 200);
});

test("F-22: scoping is inert when the tenant is not Pro (e.g. after a downgrade)", async () => {
  const { token, agent, propA, convB } = await setup({ pro: false });
  const Agent = require("../src/models/Agent");
  await Agent.findByIdAndUpdate(agent._id, { propertyIds: [propA._id] });
  const res = await assign(token, convB._id, agent._id);
  assert.equal(res.status, 200);
});

test("F-22: scope rejects properties that aren't on the tenant's account", async () => {
  const { token, agent } = await setup({ pro: true });
  const res = await scope(token, agent._id, [new mongoose.Types.ObjectId().toString()]);
  assert.equal(res.status, 400);
});

test("F-22: agent:assign over the socket is blocked with code + reason for an out-of-scope agent", async () => {
  const { token, agent, propA, convB } = await setup({ pro: true });
  await scope(token, agent._id, [propA._id]);

  const sock = Client(`http://[::1]:${serverPort()}`, { auth: { token }, transports: ["websocket"], reconnection: false });
  await new Promise((resolve, reject) => {
    sock.on("connect", resolve);
    sock.on("connect_error", (e) => reject(new Error(e.message)));
    setTimeout(() => reject(new Error("connect timeout")), 5000);
  });
  const failed = new Promise((resolve) => sock.once("conversation:assign_failed", resolve));
  sock.emit("agent:assign", { conversationId: convB._id.toString(), assignToAgentId: agent._id.toString() });
  const payload = await Promise.race([failed, new Promise((_, rej) => setTimeout(() => rej(new Error("no assign_failed")), 3000))]);

  assert.equal(payload.code, "AGENT_NOT_SCOPED_TO_PROPERTY");
  assert.match(payload.reason, /Beta Site/);

  const Conversation = require("../src/models/Conversation");
  const after = await Conversation.findById(convB._id);
  assert.equal(after.assignedAgentId, null, "conversation must stay unassigned");

  sock.disconnect();
  await new Promise((r) => setTimeout(r, 200));
});
