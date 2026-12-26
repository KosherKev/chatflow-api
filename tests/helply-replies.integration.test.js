/**
 * Helply integration, delivery side: replies written in Helply are polled in (de-duplicated,
 * cursor persisted, never echoed back), a finished reply is discarded only when a person
 * took over (not merely because an agent is online), and the typing bar is kept alive
 * while Helply thinks. Real DB + orchestrator against a fake Helply.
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

const TEST_PORT = 58773;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-helply-replies";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-helply-replies";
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

// Fake Helply: scriptable /message (delay, status) and /replies (pages by call).
const http = require("node:http");
const fake = { url: "", requests: [], msgStatus: 200, msgDelay: 0, onMessage: null, repliesStatus: 200, replies: [], cursor: null, server: null };
fake.server = http.createServer((req, res) => {
  let b = ""; req.on("data", (d) => (b += d));
  req.on("end", async () => {
    const body = b ? JSON.parse(b) : null;
    fake.requests.push({ method: req.method, path: req.url, auth: req.headers.authorization, body });
    const send = (s, o) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.headers.authorization !== "Bearer hr_live_goodkey1234567890") return send(401, { error: { code: "invalid_relay_key", message: "no" } });
    if (req.url === "/v1/relay/config") return send(200, { fallbackMessage: "Helply fallback text" });
    if (req.url.startsWith("/v1/relay/replies")) {
      if (fake.repliesStatus !== 200) return send(fake.repliesStatus, { error: { code: "boom", message: "x" } });
      return send(200, { data: fake.replies, cursor: fake.cursor });
    }
    if (req.url === "/v1/relay/message") {
      if (fake.onMessage) await fake.onMessage();
      await new Promise((r) => setTimeout(r, fake.msgDelay));
      return fake.msgStatus === 200 ? send(200, { reply: { text: "Delivery takes 2 days." } }) : send(fake.msgStatus, { error: { code: "boom", message: "x" } });
    }
    return send(200, { ok: true });
  });
});

test.before(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_helply_replies_test");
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
test.beforeEach(async () => {
  if (mongoose) await M.Property().updateMany({}, { $set: { "settings.helply.enabled": false } }); // earlier tests' properties must not be polled by this one
  fake.requests.length = 0; fake.msgStatus = 200; fake.msgDelay = 0; fake.onMessage = null; fake.repliesStatus = 200; fake.replies = []; fake.cursor = null; fakeAi.script(null); fakeAi.calls.length = 0; fakeAi.configured = true; delete process.env.AI_REPLY_ENABLED; process.env.AI_MIN_INTERVAL_MS = "0"; delete process.env.AI_MAX_REPLIES_PER_CONVERSATION; });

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
  const say = async (text) => M.Message().create({ conversationId: convo._id, tenantId, senderId: visitor.visitorId, senderType: "visitor", content: text });
  const w = { token, tenantId, property, visitor, convo, say };
  if (link) {
    const r = await request(app).put(`/api/v1/properties/${property._id}`).set("Authorization", `Bearer ${token}`)
      .send({ settings: { helply: { baseUrl: fake.url, relayKey: "hr_live_goodkey1234567890", enabled: true } } });
    assert.equal(r.status, 200, r.text);
    w.saved = r.body.data.property;
  }
  return w;
}
const ask = async (w, text, extra = {}) => {
  await w.say(text);
  const io = createFakeIo();
  const r = await orchestrator().maybeReply({ io, property: w.property, conversationId: w.convo._id, content: text, agentOnline: false, ...extra });
  return { r, io };
};
const msgs = (w) => M.Message().find({ conversationId: w.convo._id, isAi: true }).sort({ createdAt: 1 });

const replies = () => require("../src/services/helplyReplies.service");
const cursorOf = async (w) => (await M.Property().findById(w.property._id).select("+settings.helply.repliesCursor")).settings.helply.repliesCursor;
const agentMsgs = (w) => M.Message().find({ conversationId: w.convo._id, senderType: "agent" }).sort({ createdAt: 1 });
const item = (w, id, extra = {}) => ({ id, externalConversationId: String(w.convo._id), role: "agent", text: `reply ${id}`, english: null, language: "en", sentAt: "2026-12-12T10:00:00.000Z", ...extra });
const quiet = (ms = 150) => new Promise((r) => setTimeout(r, ms));
const calls = (re) => fake.requests.filter((q) => re.test(q.path));

test("poller: stores a person's Helply reply as an agent message, emits it, bumps unread, never relays it back", async () => {
  const w = await world();
  fake.replies = [item(w, "r1")];
  fake.cursor = "2026-12-12T10:00:00.000Z";
  const io = createFakeIo();
  await replies().tick(io);
  const [m] = await agentMsgs(w);
  assert.equal(m.content, "reply r1");
  assert.equal(m.isAi, false);
  assert.equal(m.helplyReplyId, "r1");
  const ev = io.emitted.filter((e) => e.event === "message:new");
  assert.equal(ev.length, 1);
  assert.equal(ev[0].rooms.length, 2, "conversation room and tenant room, one chained emit");
  assert.equal(ev[0].payload.message.content, "reply r1");
  assert.equal((await M.Conversation().findById(w.convo._id)).unreadByVisitor, 1);
  await quiet();
  assert.equal(calls(/\/v1\/relay\/events/).length, 0, "nothing echoed back to Helply");
  assert.equal(calls(/\/v1\/relay\/message/).length, 0);
});

test("poller: a held AI reply a person approved is stored as an AI message", async () => {
  const w = await world();
  fake.replies = [item(w, "a1", { role: "ai" })];
  await replies().tick(createFakeIo());
  const [m] = await agentMsgs(w);
  assert.equal(m.isAi, true);
  assert.equal(m.aiKind, "answer");
});

test("poller: de-duplicates by id (since is inclusive) and advances/persists the cursor", async () => {
  const w = await world();
  const io = createFakeIo();
  fake.replies = [item(w, "r1"), item(w, "r2")];
  fake.cursor = "2026-12-12T10:00:02.000Z";
  await replies().tick(io, Date.now());
  assert.equal(await cursorOf(w), "2026-12-12T10:00:02.000Z");
  assert.equal(calls(/replies/)[0].path, "/v1/relay/replies", "first run has no since");
  // next poll: Helply repeats r2 (inclusive) and adds r3
  fake.replies = [item(w, "r2"), item(w, "r3")];
  fake.cursor = "2026-12-12T10:00:05.000Z";
  await replies().tick(io, Date.now() + 60000);
  const polls = calls(/replies/);
  assert.equal(polls.at(-1).path, `/v1/relay/replies?since=${encodeURIComponent("2026-12-12T10:00:02.000Z")}`);
  assert.deepEqual((await agentMsgs(w)).map((m) => m.helplyReplyId), ["r1", "r2", "r3"]);
  assert.equal(await cursorOf(w), "2026-12-12T10:00:05.000Z");
  assert.equal(io.emitted.filter((e) => e.event === "message:new").length, 3);
  assert.equal((await M.Conversation().findById(w.convo._id)).unreadByVisitor, 3);
  // an older cursor never moves it back
  fake.replies = []; fake.cursor = "2026-12-12T09:00:00.000Z";
  await replies().tick(io, Date.now() + 120000);
  assert.equal(await cursorOf(w), "2026-12-12T10:00:05.000Z");
});

test("poller: concurrent polls (two instances) store a reply once", async () => {
  const w = await world();
  fake.replies = [item(w, "same")];
  await Promise.all([replies().pollProperty(createFakeIo(), w.property._id), replies().pollProperty(createFakeIo(), w.property._id)]);
  assert.equal((await agentMsgs(w)).length, 1);
});

test("poller: ignores replies for another property's conversation, bad ids and empty text", async () => {
  const w = await world();
  const other = await world({ link: false });
  fake.replies = [item(other, "x1"), item(w, "x2", { externalConversationId: "not-an-id" }), item(w, "x3", { text: "  " }), item(w, "x4")];
  await replies().tick(createFakeIo());
  assert.deepEqual((await agentMsgs(w)).map((m) => m.helplyReplyId), ["x4"]);
  assert.equal((await agentMsgs(other)).length, 0, "w's relay key cannot write into the other property's chat");
});

test("poller: a failed poll is non-fatal and keeps the cursor; it recovers", async () => {
  const w = await world();
  fake.cursor = "2026-12-12T10:00:01.000Z";
  fake.replies = [item(w, "r1")];
  await replies().tick(createFakeIo());
  fake.repliesStatus = 500;
  fake.replies = [item(w, "r2")];
  fake.cursor = "2026-12-12T10:00:09.000Z";
  await replies().tick(createFakeIo(), Date.now() + 10 * 60000); // does not throw
  assert.equal(await cursorOf(w), "2026-12-12T10:00:01.000Z");
  assert.equal((await M.Property().findById(w.property._id)).settings.helply.enabled, true);
  assert.equal((await agentMsgs(w)).length, 1);
  fake.repliesStatus = 200;
  await replies().tick(createFakeIo(), Date.now() + 20 * 60000);
  assert.deepEqual((await agentMsgs(w)).map((m) => m.helplyReplyId), ["r1", "r2"]);
});

test("poller: Helply down (unreachable) is non-fatal", async () => {
  const w = await world();
  await M.Property().findByIdAndUpdate(w.property._id, { "settings.helply.baseUrl": "http://127.0.0.1:1" });
  await replies().tick(createFakeIo());
  assert.equal((await M.Property().findById(w.property._id)).settings.helply.enabled, true);
});

test("poller: 401 disables Helply for the property", async () => {
  const w = await world();
  fake.repliesStatus = 401;
  const key = require("../src/services/helply.service").encrypt("hr_live_rotated_key");
  await M.Property().findByIdAndUpdate(w.property._id, { "settings.helply.relayKeyEnc": key });
  await replies().tick(createFakeIo());
  assert.equal((await M.Property().findById(w.property._id)).settings.helply.enabled, false);
  assert.equal((await agentMsgs(w)).length, 0);
});

test("poller: properties without Helply are never polled; a busy property waits its interval", async () => {
  const w = await world({ link: false });
  await replies().tick(createFakeIo());
  assert.equal(calls(/replies/).length, 0);
  const l = await world();
  fake.requests.length = 0;
  const now = Date.now();
  await replies().tick(createFakeIo(), now);
  await replies().tick(createFakeIo(), now + 100);
  assert.equal(calls(/replies/).length, 1, "second tick 100 ms later is not due");
});

// ─── discard rule ────────────────────────────────────────────────────────────

test("discard: an agent merely being online when Helply answers does NOT discard the reply", async () => {
  const w = await world();
  fake.onMessage = async () => { await M.Agent().create({ tenantId: w.tenantId, name: "Kofi", email: `k-${Date.now()}@example.test`, role: "agent", status: "active", isOnline: true }); };
  const { r } = await ask(w, "How long is delivery?");
  assert.deepEqual(r, { handled: true, kind: "answer" });
  assert.equal((await msgs(w)).length, 1);
  assert.equal(await credits().getBalance(w.tenantId), 4);
});

test("discard: a person replying while Helply thinks discards the reply and refunds the credit", async () => {
  const w = await world();
  fake.msgDelay = 30;
  fake.onMessage = async () => {
    await quiet(10);
    await M.Message().create({ conversationId: w.convo._id, tenantId: w.tenantId, senderId: "system", senderType: "agent", content: "I've got this" });
  };
  const { r } = await ask(w, "How long is delivery?");
  assert.deepEqual(r, { handled: false, reason: "handoff" });
  assert.equal((await msgs(w)).length, 0);
  assert.equal(await credits().getBalance(w.tenantId), 5);
});

test("discard: a person being assigned, or the chat closing, while Helply thinks discards the reply", async () => {
  for (const patch of [{ assignedAgentId: new (require("mongoose").Types.ObjectId)(), status: "open" }, { status: "closed" }]) {
    const w = await world();
    fake.onMessage = async () => { await M.Conversation().findByIdAndUpdate(w.convo._id, patch); };
    const { r } = await ask(w, "How long is delivery?");
    assert.equal(r.reason, "handoff");
    assert.equal((await msgs(w)).length, 0);
    assert.equal(await credits().getBalance(w.tenantId), 5);
  }
});

// ─── typing keep-alive ───────────────────────────────────────────────────────

test("typing: re-emitted every interval while Helply is slow, then false at the end", async () => {
  process.env.AI_TYPING_KEEPALIVE_MS = "40";
  try {
    const w = await world();
    fake.msgDelay = 250;
    const { io } = await ask(w, "How long is delivery?");
    const t = io.emitted.filter((e) => e.event === "agent:typing").map((e) => e.payload.isTyping);
    assert.ok(t.filter(Boolean).length >= 4, `expected repeated true, got ${t}`);
    assert.equal(t.at(-1), false);
    assert.equal(t.filter((x) => !x).length, 1, "exactly one false");
  } finally { delete process.env.AI_TYPING_KEEPALIVE_MS; }
});

test("typing: false is still sent when the relay fails, and the keep-alive stops", async () => {
  process.env.AI_TYPING_KEEPALIVE_MS = "30";
  try {
    const w = await world();
    fake.msgStatus = 500;
    fake.msgDelay = 100;
    const { io } = await ask(w, "How long is delivery?");
    const n = io.emitted.filter((e) => e.event === "agent:typing").length;
    assert.equal(io.emitted.filter((e) => e.event === "agent:typing").at(-1).payload.isTyping, false);
    await quiet(150);
    assert.equal(io.emitted.filter((e) => e.event === "agent:typing").length, n, "no more typing after it settled");
  } finally { delete process.env.AI_TYPING_KEEPALIVE_MS; }
});

test("typing: the built-in AI path keeps the bar alive too", async () => {
  process.env.AI_TYPING_KEEPALIVE_MS = "30";
  try {
    const w = await world({ link: false });
    await request(app).post(`/api/v1/properties/${w.property._id}/knowledge/text`).set({ Authorization: `Bearer ${w.token}` })
      .send({ title: "FAQ", content: "# Shipping\nWe ship within Ghana in 2 to 3 business days. Delivery to Accra is free for orders over 200 cedis." });
    fakeAi.script(async () => { await quiet(200); return { text: "Two days." }; });
    {
      const { io } = await ask(w, "How long is delivery to Accra?");
      const t = io.emitted.filter((e) => e.event === "agent:typing").map((e) => e.payload.isTyping);
      assert.ok(t.filter(Boolean).length >= 3, `expected repeated true, got ${t}`);
      assert.equal(t.at(-1), false);
    }
  } finally { delete process.env.AI_TYPING_KEEPALIVE_MS; }
});
