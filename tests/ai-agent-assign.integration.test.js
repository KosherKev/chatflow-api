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

const TEST_PORT = 58744;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-aiagent";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-aiagent";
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

test.before(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_aiagent_test");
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
});
test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
  setImmediate(() => process.exit(0));
});
test.beforeEach(() => { fakeAi.script(null); fakeAi.calls.length = 0; fakeAi.configured = true; delete process.env.AI_REPLY_ENABLED; process.env.AI_MIN_INTERVAL_MS = "0"; delete process.env.AI_MAX_REPLIES_PER_CONVERSATION; });

const M = {
  Tenant: () => require("../src/models/Tenant"), Agent: () => require("../src/models/Agent"), Property: () => require("../src/models/Property"),
  Conversation: () => require("../src/models/Conversation"), Message: () => require("../src/models/Message"), Visitor: () => require("../src/models/Visitor"),
  Ledger: () => require("../src/models/AiCreditLedger"),
};
const orchestrator = () => require("../src/services/aiReply.orchestrator");
const credits = () => require("../src/services/aiCredits.service");

const FAQ = `# Shipping
We ship within Ghana in 2 to 3 business days. Delivery to Accra is free for orders over 200 cedis.

# Returns and refunds
You can return unused items within 14 days of delivery for a full refund.

# Opening hours
Our shop in Osu is open Monday to Saturday from 9am to 6pm. We are closed on Sundays.`;

// A Pro tenant with AI on, a knowledge base, credits, and one pending conversation.
async function world({ pro = true, enabled = true, balance = 5, knowledge = true, expired = false } = {}) {
  const email = `own-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const reg = await request(app).post("/api/v1/auth/register").send({ name: "Owner", email, password: "correcthorse1" });
  assert.equal(reg.status, 201, `world(): register failed: ${reg.status} ${reg.text}`); // diagnostic for the known flake
  const token = reg.body.data.accessToken;
  const tenantId = reg.body.data.tenant._id;
  await M.Tenant().findByIdAndUpdate(tenantId, {
    plan: pro ? "pro" : "free", planExpiresAt: pro ? new Date(Date.now() + (expired ? -10 : 30) * DAY) : null, aiReplyCredits: balance,
  });
  const pr = await request(app).post("/api/v1/properties").set("Authorization", `Bearer ${token}`).send({ name: "Osu Shop" });
  assert.equal(pr.status, 201, `world(): create property failed: ${pr.status} ${pr.text}`); // diagnostic for the known flake
  const property = pr.body.data.property;
  if (enabled) await M.Property().findByIdAndUpdate(property._id, { "settings.aiAutoReply.enabled": true });
  if (knowledge) await request(app).post(`/api/v1/properties/${property._id}/knowledge/text`).set({ Authorization: `Bearer ${token}` }).send({ title: "FAQ", content: FAQ });
  const visitor = await M.Visitor().create({ visitorId: `v_${Math.random().toString(36).slice(2)}`, propertyId: property._id, tenantId });
  const convo = await M.Conversation().create({ visitorId: visitor._id, propertyId: property._id, tenantId, status: "pending", subject: "hi" });
  const prop = await M.Property().findById(property._id);
  const say = async (text) => M.Message().create({ conversationId: convo._id, tenantId, senderId: visitor.visitorId, senderType: "visitor", content: text });
  return { token, tenantId, property: prop, widgetId: property.widgetId, visitor, convo, say };
}
const ask = async (w, text, io = createFakeIo()) => {
  await w.say(text);
  const r = await orchestrator().maybeReply({ io, property: w.property, conversationId: w.convo._id, content: text });
  return { r, io };
};
const aiMessages = (w) => M.Message().find({ conversationId: w.convo._id, isAi: true }).sort({ createdAt: 1 });
const balance = (w) => credits().getBalance(w.tenantId);

// ─── AI agent as assignee ──────────────────────────────────────────────────

const assignAi = (w) => request(app).put(`/api/v1/conversations/${w.convo._id}/assign`)
  .set("Authorization", `Bearer ${w.token}`).send({ agentId: "ai" });
const waitFor = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = await fn(); if (v) return v; await new Promise((r) => setTimeout(r, 50)); }
  return null;
};

test("assigning the AI agent answers what is already pending, uses a credit, and keeps the chat off human assignees", async () => {
  const w = await world({ balance: 3 });
  await w.say("Do you ship to Accra and is delivery free?");
  const res = await assignAi(w);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.conversation.aiHandled, true);
  assert.equal(res.body.data.conversation.assignedAgentId, null);

  const answered = await waitFor(async () => (await aiMessages(w)).length > 0);
  assert.ok(answered, "the pending question gets answered without another visitor message");
  assert.equal(await balance(w), 2);
  const convo = await M.Conversation().findById(w.convo._id);
  assert.equal(convo.status, "open");
  assert.equal(convo.aiHandled, true);
});

test("AI agent: ignores the property switch, online agents and the reply cap; sees the whole history", async () => {
  process.env.AI_MAX_REPLIES_PER_CONVERSATION = "1";
  const w = await world({ balance: 5, enabled: false });
  await M.Agent().create({ tenantId: w.tenantId, name: "Ama", email: `ama-${Date.now()}@example.test`, role: "agent", status: "active", isOnline: true });
  await M.Conversation().findByIdAndUpdate(w.convo._id, { aiHandled: true, status: "open" });
  for (let i = 0; i < 12; i++) await w.say(i === 0 ? "What are your opening hours?" : `filler message ${i}`);
  const a = await ask(w, "And how long does shipping take?");
  const b = await ask(w, "Can I return an item after 14 days?");
  assert.equal(a.r.kind, "answer");
  assert.equal(b.r.kind, "answer", "no per-conversation cap in AI-agent mode");
  assert.equal((await aiMessages(w)).length, 2);
  // 12 earlier visitor messages + the new one: far more than the normal 8-message window
  const sent = fakeAi.calls[0].userContent;
  assert.match(sent, /opening hours/i, "the first message of a long chat is still in context");
});

test("AI agent can't answer → visitor gets the fallback, the chat goes back to pending, the team is told", async () => {
  const w = await world({ balance: 2 });
  await M.Conversation().findByIdAndUpdate(w.convo._id, { aiHandled: true, status: "open" });
  const { r, io } = await ask(w, "Can you build me a custom spaceship?");
  assert.equal(r.kind, "fallback");
  const convo = await M.Conversation().findById(w.convo._id);
  assert.equal(convo.aiHandled, false);
  assert.equal(convo.status, "pending");
  const upd = io.emitted.find((e) => e.event === "conversation:updated");
  assert.equal(upd.payload.needsHuman, true);
  assert.equal(upd.payload.aiHandled, false);
  assert.equal((await aiMessages(w)).filter((m) => m.aiKind === "fallback").length, 1);
});

test("AI agent with no credits left hands the chat back instead of going silent", async () => {
  const w = await world({ balance: 1 });
  await M.Conversation().findByIdAndUpdate(w.convo._id, { aiHandled: true, status: "open" });
  await ask(w, "How long does shipping take?"); // uses the last credit
  const { r, io } = await ask(w, "And what are your opening hours?");
  assert.equal(r.reason, "no_credits");
  const convo = await M.Conversation().findById(w.convo._id);
  assert.equal(convo.aiHandled, false);
  assert.equal(convo.status, "pending");
  assert.ok(io.emitted.some((e) => e.event === "conversation:updated" && e.payload.needsHuman));
});

test("assign AI: refused without credits (402) or on the Free plan (403)", async () => {
  const none = await world({ balance: 0 });
  assert.equal((await assignAi(none)).status, 402);
  const free = await world({ pro: false });
  assert.equal((await assignAi(free)).status, 403);
  assert.equal((await M.Conversation().findById(none.convo._id)).aiHandled, false);
});

test("a human taking the chat (assign or reply) ends AI-agent mode", async () => {
  const w = await world({ balance: 3 });
  const agent = await M.Agent().create({ tenantId: w.tenantId, name: "Ama", email: `ama2-${Date.now()}@example.test`, role: "agent", status: "active" });
  await M.Conversation().findByIdAndUpdate(w.convo._id, { aiHandled: true, status: "open" });
  const res = await request(app).put(`/api/v1/conversations/${w.convo._id}/assign`)
    .set("Authorization", `Bearer ${w.token}`).send({ agentId: String(agent._id), force: true });
  assert.equal(res.status, 200);
  assert.equal((await M.Conversation().findById(w.convo._id)).aiHandled, false);

  await M.Conversation().findByIdAndUpdate(w.convo._id, { aiHandled: true });
  const sent = await request(app).post("/api/v1/messages").set("Authorization", `Bearer ${w.token}`)
    .send({ conversationId: String(w.convo._id), content: "I'll take it from here" });
  assert.equal(sent.status, 201);
  assert.equal((await M.Conversation().findById(w.convo._id)).aiHandled, false);
});

test("GET one conversation includes the last-message preview, so refreshing an inbox row doesn't blank it", async () => {
  const w = await world();
  await w.say("first");
  await w.say("latest words");
  const res = await request(app).get(`/api/v1/conversations/${w.convo._id}`).set("Authorization", `Bearer ${w.token}`);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.conversation.lastMessage.content, "latest words");
  assert.equal(res.body.data.conversation.lastMessage.senderType, "visitor");
});
