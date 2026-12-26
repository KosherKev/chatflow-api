/**
 * Every human takeover / state change reaches Helply as the right relay event, exactly once,
 * without ever blocking ChatFlow. Real REST + Socket.IO paths against a fake Helply.
 */
const test = require("node:test");
const { serverPort } = require("./helpers/serverPort");
const assert = require("node:assert/strict");
const path = require("node:path");
const http = require("node:http");

let MongoMemoryServer;
try {
  ({ MongoMemoryServer } = require("mongodb-memory-server"));
} catch {
  console.error("mongodb-memory-server not installed — run `npm install` (devDependencies) first.");
  process.exit(1);
}

const TEST_PORT = 58771;
process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-helply-events";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-helply-events";
process.env.JWT_ACCESS_EXPIRES = "15m";
process.env.JWT_REFRESH_EXPIRES = "7d";
process.env.APP_URL = `http://localhost:${TEST_PORT}`;
process.env.APP_NAME = "ChatFlow";
process.env.GEMINI_API_KEY = "";
process.env.EMAIL_SERVICE_URL = "http://127.0.0.1:1"; // deliberately unreachable — fire-and-forget
process.env.EMAIL_API_KEY = "test";
process.env.TRUST_PROXY = "loopback";
process.env.RATE_LIMIT_AUTH_WINDOW_MS = "60000";
process.env.RATE_LIMIT_AUTH_MAX = "1000";
process.env.RATE_LIMIT_GENERAL_WINDOW_MS = "60000";
process.env.RATE_LIMIT_GENERAL_MAX = "1000";

// No real Cloudinary: patched before server.js loads the upload controller.
require("../src/services/cloudinary.service").uploadToCloudinary = async () => ({ secure_url: "https://cdn.example.test/f", public_id: "f" });

const KEY = "hr_live_goodkey1234567890";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Fake Helply. mode: "ok" | "hang" (never answers) | "error" (500) | "unknown" (404)
const fake = { url: "", requests: [], mode: "ok", delayFor: {}, hanging: [] };
fake.server = http.createServer((req, res) => {
  let b = "";
  req.on("data", (d) => (b += d));
  req.on("end", async () => {
    const body = b ? JSON.parse(b) : null;
    const send = (s, o) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.url === "/v1/relay/config") {
      if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { error: { code: "invalid_relay_key", message: "Invalid relay key" } });
      return send(200, { fallbackMessage: "x" });
    }
    if (req.url === "/v1/relay/message") return send(200, { reply: { text: "AI answer" } });
    await sleep(fake.delayFor[body.type] || 0);
    fake.requests.push({ path: req.url, body });
    if (fake.mode === "hang") return fake.hanging.push(res);
    if (fake.mode === "error") return send(500, { error: { code: "internal_error", message: "Something went wrong" } });
    if (fake.mode === "unknown") return send(404, { error: { code: "conversation_not_found", message: "Conversation not found" } });
    send(200, { ok: true });
  });
});

let mongod, app, request, mongoose, Client;
const sockets = [];

test.before(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_helply_events_test");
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
  await new Promise((r) => fake.server.listen(0, "127.0.0.1", r));
  fake.url = `http://127.0.0.1:${fake.server.address().port}`;
  await sleep(300);
});
test.after(async () => {
  sockets.forEach((s) => s.close());
  fake.server.closeAllConnections();
  fake.server.close();
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
  setImmediate(() => process.exit(0));
});
test.beforeEach(async () => {
  await sleep(100); // let the previous test's fire-and-forget events land first
  fake.hanging.splice(0).forEach((res) => res.destroy());
  fake.requests.length = 0;
  fake.mode = "ok";
  fake.delayFor = {};
});

const Conversation = () => require("../src/models/Conversation");

async function world({ link = true, status = "pending", aiHandled = false } = {}) {
  const email = `own-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const reg = await request(app).post("/api/v1/auth/register").send({ name: "Owner", email, password: "correcthorse1" });
  const token = reg.body.data.accessToken;
  const tenantId = reg.body.data.tenant._id;
  await require("../src/models/Tenant").findByIdAndUpdate(tenantId, { plan: "pro", planExpiresAt: new Date(Date.now() + 864e5), aiReplyCredits: 5 });
  const property = (await request(app).post("/api/v1/properties").set("Authorization", `Bearer ${token}`).send({ name: "Shop" })).body.data.property;
  if (link) {
    const r = await request(app).put(`/api/v1/properties/${property._id}`).set("Authorization", `Bearer ${token}`)
      .send({ settings: { helply: { baseUrl: fake.url, relayKey: KEY, enabled: true } } });
    assert.equal(r.status, 200, r.text);
  }
  const reg2 = (await request(app).post("/api/v1/widget/visitor").send({ widgetId: property.widgetId })).body.data;
  const visitor = await require("../src/models/Visitor").findOne({ visitorId: reg2.visitor.visitorId });
  const convo = await Conversation().create({ visitorId: visitor._id, propertyId: property._id, tenantId, status, aiHandled, subject: "hi" });
  const agent = await require("../src/models/Agent").findOne({ tenantId });
  return { token, tenantId, property, visitorToken: reg2.visitorToken, agent, id: String(convo._id) };
}

const connect = async (token) => {
  const s = Client(`http://[::1]:${serverPort()}`, { auth: { token }, transports: ["websocket"], reconnection: false });
  sockets.push(s);
  await new Promise((resolve, reject) => { s.once("connect", resolve); s.once("connect_error", reject); });
  return s;
};

const auth = (w, r) => r.set("Authorization", `Bearer ${w.token}`);
const reply = (w, body = {}) => auth(w, request(app).post("/api/v1/messages")).send({ conversationId: w.id, content: "A person here", ...body });
const assign = (w, agentId, extra = {}) => auth(w, request(app).put(`/api/v1/conversations/${w.id}/assign`)).send({ agentId, ...extra });
const close = (w) => auth(w, request(app).put(`/api/v1/conversations/${w.id}/close`));
const upload = (w, token = w.token, content = "") => request(app).post("/api/v1/upload").set("Authorization", `Bearer ${token}`)
  .field("conversationId", w.id).field("content", content).attach("file", Buffer.from("%PDF-1.4"), { filename: "id-card.pdf", contentType: "application/pdf" });

// Events Helply received for this conversation, after at least `n` arrived and a quiet period (to catch extras).
const events = async (w, n = 0) => {
  const mine = () => fake.requests.filter((q) => q.path === "/v1/relay/events" && q.body.externalConversationId === w.id).map((q) => q.body);
  for (let i = 0; i < 100 && mine().length < n; i++) await sleep(20);
  await sleep(250);
  return mine();
};
const types = async (w, n) => (await events(w, n)).map((e) => e.type);
const until = async (fn) => { for (let i = 0; i < 100; i++) { if (await fn()) return; await sleep(20); } assert.fail("timed out"); };
const closed = (w) => async () => (await Conversation().findById(w.id)).status === "closed";

test("REST agent reply: agent_joined once on takeover, agent_message per reply", async () => {
  const w = await world();
  assert.equal((await reply(w)).status, 201);
  assert.equal((await reply(w, { content: "Second" })).status, 201);
  const ev = await events(w, 3);
  assert.deepEqual(ev.map((e) => e.type), ["agent_joined", "agent_message", "agent_message"]);
  assert.deepEqual(ev.slice(1).map((e) => e.text), ["A person here", "Second"]);
});

test("REST agent reply takes an AI-agent chat over", async () => {
  const w = await world({ status: "open", aiHandled: true });
  await reply(w);
  assert.deepEqual(await types(w, 2), ["agent_joined", "agent_message"]);
  assert.equal((await Conversation().findById(w.id)).aiHandled, false);
});

test("duplicate delivery of one REST send reports it once, retried or concurrent", async () => {
  const w = await world();
  await reply(w, { clientId: "c1" });
  assert.equal((await reply(w, { clientId: "c1" })).status, 200);
  assert.deepEqual(await types(w, 2), ["agent_joined", "agent_message"]);

  const w2 = await world();
  await Promise.all([reply(w2, { clientId: "c2" }), reply(w2, { clientId: "c2" }), reply(w2, { clientId: "c2" })]);
  assert.deepEqual((await types(w2, 2)).sort(), ["agent_joined", "agent_message"]);
});

test("visitor messages over REST are never reported as agent events", async () => {
  const w = await world();
  const r = await request(app).post("/api/v1/messages").set("Authorization", `Bearer ${w.visitorToken}`).send({ conversationId: w.id, content: "me" });
  assert.equal(r.status, 201);
  assert.equal((await upload(w, w.visitorToken)).status, 201);
  assert.deepEqual(await types(w), []);
});

test("agent attachment: takeover plus a placeholder agent_message, never the file name", async () => {
  const w = await world({ status: "open", aiHandled: true });
  assert.equal((await upload(w)).status, 201);
  const ev = await events(w, 2);
  assert.deepEqual(ev.map((e) => e.type), ["agent_joined", "agent_message"]);
  assert.equal(ev[1].text, "[File attachment]");
  assert.equal((await Conversation().findById(w.id)).aiHandled, false);
});

test("socket agent:message: same events, and it takes an AI-agent chat over", async () => {
  const w = await world({ status: "open", aiHandled: true });
  const s = await connect(w.token);
  s.emit("agent:message", { conversationId: w.id, content: "by socket" });
  assert.deepEqual(await types(w, 2), ["agent_joined", "agent_message"]);
  assert.equal((await Conversation().findById(w.id)).aiHandled, false);
});

test("socket agent:assign sends agent_joined once, even when repeated", async () => {
  const w = await world();
  const s = await connect(w.token);
  s.emit("agent:assign", { conversationId: w.id });
  assert.deepEqual(await types(w, 1), ["agent_joined"]);
  s.emit("agent:assign", { conversationId: w.id }); // already assigned
  assert.deepEqual(await types(w), ["agent_joined"]);
});

test("REST assign: re-assigning the same person says nothing new", async () => {
  const w = await world();
  const me = String(w.agent._id);
  assert.equal((await assign(w, me)).status, 200);
  assert.equal((await assign(w, me)).status, 400); // already assigned
  const forced = await assign(w, me, { force: true });
  assert.equal(forced.status, 200);
  assert.equal(String(forced.body.data.conversation.assignedAgentId._id), me);
  assert.deepEqual(await types(w, 1), ["agent_joined"]);
});

test("assigning the AI agent sends agent_left once", async () => {
  const w = await world({ status: "open" });
  const r = await assign(w, "ai");
  assert.equal(r.status, 200);
  assert.equal(r.body.data.conversation.aiHandled, true);
  assert.equal((await assign(w, "ai")).status, 200);
  assert.deepEqual(await types(w, 1), ["agent_left"]);
});

test("socket agent:close sends conversation_closed once; later closes send nothing", async () => {
  const w = await world({ status: "open", aiHandled: true });
  const s = await connect(w.token);
  const v = await connect(w.visitorToken);
  s.emit("agent:close", { conversationId: w.id });
  assert.deepEqual(await types(w, 1), ["conversation_closed"]);
  assert.equal((await Conversation().findById(w.id)).aiHandled, false);
  s.emit("agent:close", { conversationId: w.id });
  v.emit("visitor:close", { conversationId: w.id });
  assert.equal((await close(w)).status, 404);
  assert.deepEqual(await types(w), ["conversation_closed"]);
});

test("visitor:close sends conversation_closed once", async () => {
  const w = await world({ status: "open", aiHandled: true });
  const v = await connect(w.visitorToken);
  v.emit("visitor:close", { conversationId: w.id });
  v.emit("visitor:close", { conversationId: w.id });
  assert.deepEqual(await types(w, 1), ["conversation_closed"]);
});

test("events of one conversation arrive in the order things happened, even when Helply is slow", async () => {
  const w = await world();
  fake.delayFor = { agent_joined: 150, agent_message: 80 };
  await reply(w);
  await close(w);
  await auth(w, request(app).put(`/api/v1/conversations/${w.id}/reopen`));
  assert.deepEqual(await types(w, 4), ["agent_joined", "agent_message", "conversation_closed", "conversation_reopened"]);
});

// Every path once; each must still do its ChatFlow job.
async function everyPath() {
  const a = await world();
  const t0 = Date.now();
  assert.equal((await reply(a)).status, 201);
  assert.equal((await upload(a)).status, 201);
  assert.equal((await close(a)).status, 200);

  const b = await world();
  assert.equal((await assign(b, String(b.agent._id))).status, 200);
  assert.equal((await assign(b, "ai", { force: true })).status, 200);

  const c = await world();
  const s = await connect(c.token);
  s.emit("agent:assign", { conversationId: c.id });
  await until(async () => !!(await Conversation().findById(c.id)).assignedAgentId);
  s.emit("agent:message", { conversationId: c.id, content: "x" });
  await until(async () => !!(await require("../src/models/Message").exists({ conversationId: c.id })));
  s.emit("agent:close", { conversationId: c.id });
  await until(closed(c));

  const d = await world();
  const v = await connect(d.visitorToken);
  v.emit("visitor:close", { conversationId: d.id });
  await until(closed(d));
  return { worlds: [a, b, c, d], ms: Date.now() - t0 };
}

const EXPECTED = [
  ["agent_joined", "agent_message", "agent_message", "conversation_closed"], // REST reply, upload, REST close
  ["agent_joined", "agent_left"], // REST assign, AI-agent assign
  ["agent_joined", "agent_message", "conversation_closed"], // socket assign, message, close
  ["conversation_closed"], // visitor close
];

for (const [mode, name] of [["error", "returning 500"], ["unknown", "not knowing the chat (404)"], ["hang", "hanging"]]) {
  test(`Helply ${name}: ChatFlow is unaffected and nothing is retried`, { timeout: 30000 }, async () => {
    fake.mode = mode;
    const { worlds, ms } = await everyPath();
    assert.ok(ms < 7000, `ChatFlow waited on Helply (${ms}ms)`); // the event timeout is 8s
    for (const [i, w] of worlds.entries()) {
      // While Helply hangs, a conversation's later events wait behind the first one.
      const expected = mode === "hang" ? EXPECTED[i].slice(0, 1) : EXPECTED[i];
      assert.deepEqual(await types(w, expected.length), expected);
    }
  });
}

test("Helply unreachable (nothing listening): ChatFlow is unaffected", async () => {
  const w = await world();
  await require("../src/models/Property").updateOne({ _id: w.property._id }, { "settings.helply.baseUrl": "http://127.0.0.1:1" });
  assert.equal((await reply(w)).status, 201);
  assert.equal((await close(w)).status, 200);
  assert.deepEqual(await types(w), []);
});

test("conversations not linked to Helply send nothing on any path", async () => {
  const check = async (w) => {
    await reply(w);
    await upload(w);
    await assign(w, "ai", { force: true });
    await close(w);
    const s = await connect(w.token);
    const v = await connect(w.visitorToken);
    await Conversation().updateOne({ _id: w.id }, { status: "pending", assignedAgentId: null });
    s.emit("agent:assign", { conversationId: w.id });
    await sleep(100);
    s.emit("agent:message", { conversationId: w.id, content: "x" });
    await sleep(100);
    s.emit("agent:close", { conversationId: w.id });
    await until(closed(w));
    await Conversation().updateOne({ _id: w.id }, { status: "open" });
    v.emit("visitor:close", { conversationId: w.id });
    await until(closed(w));
    assert.deepEqual(await types(w), []);
  };
  await check(await world({ link: false }));
  const off = await world();
  await require("../src/models/Property").updateOne({ _id: off.property._id }, { "settings.helply.enabled": false });
  await check(off);
});

test("AI replies never produce events (no echo loop)", async () => {
  const w = await world({ status: "open", aiHandled: true });
  const { createFakeIo } = require("./helpers/fakeAi");
  await require("../src/models/Property").updateOne({ _id: w.property._id }, { "settings.aiAutoReply.enabled": true });
  const r = await require("../src/services/aiReply.orchestrator").maybeReply({
    io: createFakeIo(), property: await require("../src/models/Property").findById(w.property._id), conversationId: w.id, content: "q", agentOnline: false,
  });
  assert.equal(r.kind, "answer");
  assert.deepEqual(await types(w), []);
});

test("Helply's { error: { code } } shape is parsed to a string code", async () => {
  const helply = require("../src/services/helply.service");
  const r = await helply.getConfig({ baseUrl: fake.url, relayKey: "hr_live_wrong" });
  assert.equal(r.status, 401);
  assert.equal(r.code, "invalid_relay_key");
});
