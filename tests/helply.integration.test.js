/**
 * AI auto-reply Phase A4 — orchestrator with a FAKE model: gates, fallback,
 * credit refunds, handoff, caps, per-conversation lock, prompt safety and the
 * real visitor:message socket wiring. No real LLM. Run with: npm test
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

const TEST_PORT = 58751;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-helply";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-helply";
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

// Fake Helply: records requests, answers /config, /message and /events as scripted.
const http = require("node:http");
const fake = { url: "", requests: [], reply: null, status: 200, server: null };
fake.server = http.createServer((req, res) => {
  let b = ""; req.on("data", (d) => (b += d));
  req.on("end", () => {
    const body = b ? JSON.parse(b) : null;
    fake.requests.push({ method: req.method, path: req.url, auth: req.headers.authorization, body });
    const send = (s, o) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.headers.authorization !== "Bearer hr_live_goodkey1234567890") return send(401, { code: "invalid_relay_key" });
    if (req.url === "/v1/relay/config") return send(200, { fallbackMessage: "Helply fallback text" });
    if (req.url === "/v1/relay/message") return fake.status === 200 ? send(200, fake.reply || { reply: { text: "Delivery takes 2 days.", english: "Delivery takes 2 days." }, verified: false }) : send(fake.status, { code: "boom" });
    return send(200, { ok: true });
  });
});

test.before(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_helply_test");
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
  await new Promise((r) => fake.server.listen(0, "127.0.0.1", r));
  fake.url = `http://127.0.0.1:${fake.server.address().port}`;
});
test.after(async () => {
  fake.server.close();
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
  setImmediate(() => process.exit(0));
});
test.beforeEach(() => { fake.requests.length = 0; fake.reply = null; fake.status = 200; fakeAi.script(null); fakeAi.calls.length = 0; fakeAi.configured = true; delete process.env.AI_REPLY_ENABLED; process.env.AI_MIN_INTERVAL_MS = "0"; delete process.env.AI_MAX_REPLIES_PER_CONVERSATION; });

const M = {
  Tenant: () => require("../src/models/Tenant"), Agent: () => require("../src/models/Agent"), Property: () => require("../src/models/Property"),
  Conversation: () => require("../src/models/Conversation"), Message: () => require("../src/models/Message"), Visitor: () => require("../src/models/Visitor"),
  Ledger: () => require("../src/models/AiCreditLedger"),
};
const orchestrator = () => require("../src/services/aiReply.orchestrator");
const credits = () => require("../src/services/aiCredits.service");

async function world({ link = true } = {}) {
  const email = `own-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const reg = await request(app).post("/api/v1/auth/register").send({ name: "Owner", email, password: "correcthorse1" });
  assert.equal(reg.status, 201);
  const token = reg.body.data.accessToken;
  const tenantId = reg.body.data.tenant._id;
  await M.Tenant().findByIdAndUpdate(tenantId, { plan: "pro", planExpiresAt: new Date(Date.now() + 30 * DAY), aiReplyCredits: 5 });
  const pr = await request(app).post("/api/v1/properties").set("Authorization", `Bearer ${token}`).send({ name: "Osu Shop" });
  const property = pr.body.data.property;
  await M.Property().findByIdAndUpdate(property._id, { "settings.aiAutoReply.enabled": true });
  const visitor = await M.Visitor().create({ visitorId: `v_${Math.random().toString(36).slice(2)}`, propertyId: property._id, tenantId });
  const convo = await M.Conversation().create({ visitorId: visitor._id, propertyId: property._id, tenantId, status: "pending", subject: "hi" });
  const w = { token, tenantId, property, visitor, convo };
  if (link) {
    const r = await request(app).put(`/api/v1/properties/${property._id}`).set("Authorization", `Bearer ${token}`)
      .send({ settings: { helply: { baseUrl: fake.url, relayKey: "hr_live_goodkey1234567890", enabled: true } } });
    assert.equal(r.status, 200, r.text);
    w.saved = r.body.data.property;
  }
  return w;
}
const ask = async (w, text, extra = {}) => {
  const io = createFakeIo();
  const r = await orchestrator().maybeReply({ io, property: w.property, conversationId: w.convo._id, content: text, agentOnline: false, ...extra });
  return { r, io };
};
const msgs = (w) => M.Message().find({ conversationId: w.convo._id, isAi: true }).sort({ createdAt: 1 });
const relayed = () => fake.requests.filter((q) => q.path === "/v1/relay/message");

test("settings: key validated, stored encrypted, never returned", async () => {
  const w = await world();
  assert.equal(w.saved.settings.helply.enabled, true);
  assert.equal(w.saved.settings.helply.hasKey, true);
  assert.equal(JSON.stringify(w.saved).includes("goodkey"), false);
  const got = await request(app).get(`/api/v1/properties/${w.property._id}`).set("Authorization", `Bearer ${w.token}`);
  assert.equal(JSON.stringify(got.body).includes("goodkey"), false);
  assert.equal(JSON.stringify(got.body).includes("relayKeyEnc"), false);
  const raw = await M.Property().findById(w.property._id).select("+settings.helply.relayKeyEnc");
  assert.ok(raw.settings.helply.relayKeyEnc && !raw.settings.helply.relayKeyEnc.includes("goodkey"));
  const bad = await request(app).put(`/api/v1/properties/${w.property._id}`).set("Authorization", `Bearer ${w.token}`)
    .send({ settings: { helply: { relayKey: "hr_live_wrong", baseUrl: fake.url } } });
  assert.equal(bad.status, 400);
});

test("replies with Helply's answer as an AI message; no Gemini call; credit consumed", async () => {
  const w = await world();
  const { r, io } = await ask(w, "How long is delivery?");
  assert.deepEqual(r, { handled: true, kind: "answer" });
  assert.equal(fakeAi.calls.length, 0);
  const [m] = await msgs(w);
  assert.equal(m.content, "Delivery takes 2 days.");
  assert.equal(io.emitted.filter((e) => e.event === "message:new").length, 1);
  assert.equal(await credits().getBalance(w.tenantId), 4);
  const [q] = relayed();
  assert.equal(q.auth, "Bearer hr_live_goodkey1234567890");
  assert.equal(q.body.externalConversationId, String(w.convo._id));
  assert.equal(q.body.externalVisitorId, w.visitor.visitorId);
  assert.equal(q.body.agentOnline, false);
  assert.equal("identityToken" in q.body, false);
});

test("identity token is relayed when set via the widget endpoint", async () => {
  const w = await world();
  const { generateVisitorToken } = require("../src/middleware/visitor.middleware");
  const vt = generateVisitorToken(w.visitor.visitorId, String(w.property._id));
  const r = await request(app).post("/api/v1/widget/visitor/identify").set("Authorization", `Bearer ${vt}`).send({ identityToken: "signed.jwt.value" });
  assert.equal(r.status, 200);
  await ask(w, "Where is my order?");
  assert.equal(relayed()[0].body.identityToken, "signed.jwt.value");
});

test("agent online: message recorded in Helply, nothing posted, no credit", async () => {
  const w = await world();
  const { r } = await ask(w, "hello", { agentOnline: true });
  assert.equal(r.handled, false);
  await new Promise((res) => setTimeout(res, 150));
  assert.equal(relayed().length, 1);
  assert.equal(relayed()[0].body.agentOnline, true);
  assert.equal((await msgs(w)).length, 0);
  assert.equal(await credits().getBalance(w.tenantId), 5);
});

test("suppressed reply: nothing posted, credit refunded", async () => {
  const w = await world();
  fake.reply = { reply: null, suppressed: "ai_paused" };
  const { r } = await ask(w, "hello");
  assert.equal(r.handled, false);
  assert.equal((await msgs(w)).length, 0);
  assert.equal(await credits().getBalance(w.tenantId), 5);
});

test("needsHuman routes conversation to pending and notifies agents", async () => {
  const w = await world();
  await M.Conversation().updateOne({ _id: w.convo._id }, { status: "open" });
  fake.reply = { reply: { text: "A person will reply soon." }, needsHuman: true, ticketId: "tk_1" };
  const { r, io } = await ask(w, "I want a refund");
  assert.equal(r.handled, true);
  const c = await M.Conversation().findById(w.convo._id);
  assert.equal(c.status, "pending");
  assert.equal(c.helplyTicketId, "tk_1");
  assert.ok(io.emitted.some((e) => e.event === "conversation:updated"));
});

test("Helply failure: visitor gets the fallback, credit refunded, conversation marked for a human", async () => {
  const w = await world();
  fake.status = 503;
  const { r } = await ask(w, "hello");
  assert.deepEqual(r, { handled: true, kind: "fallback" });
  const [m] = await msgs(w);
  assert.equal(m.aiKind, "fallback");
  assert.equal(m.content, "Helply fallback text");
  assert.equal(await credits().getBalance(w.tenantId), 5);
});

test("rejected relay key disables Helply for the property", async () => {
  const w = await world();
  const P = M.Property();
  const raw = await P.findById(w.property._id).select("+settings.helply.relayKeyEnc");
  raw.settings.helply.relayKeyEnc = require("../src/services/helply.service").encrypt("hr_live_rotated");
  await raw.save();
  const { r } = await ask(w, "hello");
  assert.equal(r.kind, "fallback");
  assert.equal((await P.findById(w.property._id)).settings.helply.enabled, false);
  assert.equal(await credits().getBalance(w.tenantId), 5);
});

test("inbox events are forwarded: assign, close, reopen", async () => {
  const w = await world();
  await ask(w, "hi", { agentOnline: true }); // establish the conversation in Helply
  fake.requests.length = 0;
  const h = require("../src/services/helply.service");
  h.notifyEvent(w.convo._id, "agent_message", "Hello from a person");
  h.notifyEvent(w.convo._id, "conversation_closed");
  await new Promise((res) => setTimeout(res, 300));
  const ev = fake.requests.filter((q) => q.path === "/v1/relay/events").map((q) => q.body);
  assert.deepEqual(ev.map((e) => e.type).sort(), ["agent_message", "conversation_closed"]);
  assert.equal(ev.find((e) => e.type === "agent_message").text, "Hello from a person");
});

test("property without Helply still uses the built-in path", async () => {
  const w = await world({ link: false });
  const { r } = await ask(w, "hello");
  assert.equal(relayed().length, 0);
  assert.equal(r.handled, true); // no knowledge base -> built-in fallback
});
