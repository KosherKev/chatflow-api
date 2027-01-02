/**
 * Helply calls that end with no usable reply must hand the chat to a person exactly once (no silent gap). Fake Helply, in-memory Mongo.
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

const TEST_PORT = 58764;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-silent";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-silent";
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
const fake = { url: "", requests: [], reply: null, status: 200, raw: null, drop: false, server: null };
fake.server = http.createServer((req, res) => {
  let b = ""; req.on("data", (d) => (b += d));
  req.on("end", () => {
    const body = b ? JSON.parse(b) : null;
    fake.requests.push({ method: req.method, path: req.url, auth: req.headers.authorization, body });
    const send = (s, o) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.headers.authorization !== "Bearer hr_live_goodkey1234567890") return send(401, { code: "invalid_relay_key" });
    if (req.url === "/v1/relay/config") return send(200, { fallbackMessage: "Helply fallback text" });
    if (req.url === "/v1/relay/message" && fake.drop) return req.socket.destroy();
    if (req.url === "/v1/relay/message" && fake.raw !== null) { res.writeHead(fake.status, { "content-type": "application/json" }); return res.end(fake.raw); }
    if (req.url === "/v1/relay/message") return fake.status === 200 ? send(200, fake.reply || { reply: { text: "Delivery takes 2 days.", english: "Delivery takes 2 days." }, verified: false }) : send(fake.status, { code: "boom" });
    return send(200, { ok: true });
  });
});

test.before(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_silent_gap_test");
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
test.beforeEach(() => { fake.requests.length = 0; fake.reply = null; fake.status = 200; fake.raw = null; fake.drop = false; fakeAi.script(null); fakeAi.calls.length = 0; fakeAi.configured = true; delete process.env.AI_REPLY_ENABLED; process.env.AI_MIN_INTERVAL_MS = "0"; delete process.env.AI_MAX_REPLIES_PER_CONVERSATION; });

const M = {
  Tenant: () => require("../src/models/Tenant"), Agent: () => require("../src/models/Agent"), Property: () => require("../src/models/Property"),
  Conversation: () => require("../src/models/Conversation"), Message: () => require("../src/models/Message"), Visitor: () => require("../src/models/Visitor"),
  Ledger: () => require("../src/models/AiCreditLedger"),
};
const email = require("../src/services/email.service");
const fcm = require("../src/services/fcm.service");
const sent = { mail: [], push: [] };
const origMail = email.sendNewConversationNotification, origPush = fcm.sendAiHandoffPush, origNew = fcm.sendNewConversationPush;
email.sendNewConversationNotification = (...a) => { sent.mail.push(a); };
fcm.sendAiHandoffPush = async (...a) => { sent.push.push(a); };
fcm.sendNewConversationPush = async () => { throw new Error("handoff must use sendAiHandoffPush"); };
test.after(() => { email.sendNewConversationNotification = origMail; fcm.sendAiHandoffPush = origPush; fcm.sendNewConversationPush = origNew; });
test.beforeEach(() => { sent.mail.length = 0; sent.push.length = 0; });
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


const FAQ = "Shipping\nWe ship to Accra. Delivery takes 2 days and costs 20 cedis.\n\nHours\nWe open 9am to 5pm Monday to Friday.";
async function setup({ link = true, aiMode = false, balance = 5, knowledge = false } = {}) {
  const w = await world({ link });
  await M.Tenant().findByIdAndUpdate(w.tenantId, { aiReplyCredits: balance });
  await M.Agent().create({ tenantId: w.tenantId, name: "Ama", email: `ama-${Date.now()}-${Math.random()}@example.test`, role: "agent", status: "active", isOnline: false, fcmTokens: [{ token: "tok-1" }] });
  if (knowledge) await request(app).post(`/api/v1/properties/${w.property._id}/knowledge/text`).set("Authorization", `Bearer ${w.token}`).send({ title: "FAQ", content: FAQ });
  await M.Conversation().updateOne({ _id: w.convo._id }, { status: aiMode ? "open" : "open", aiHandled: aiMode });
  w.property = await M.Property().findById(w.property._id);
  return w;
}
const convoOf = (w) => M.Conversation().findById(w.convo._id);
const notifiedOnce = (label) => {
  assert.equal(sent.mail.length, 1, `${label}: one email`);
  assert.equal(sent.push.length, 1, `${label}: one push`);
};
const checkPush = (w) => {
  const [agents, , preview, convoId] = sent.push[0];
  assert.equal(agents.length, 1);
  assert.equal(convoId, String(w.convo._id));
  assert.ok(preview.length > 0);
};


const STD = "Thanks for reaching out! An agent will be with you shortly.";
const AI_KINDS = (w) => M.Message().countDocuments({ conversationId: w.convo._id, isAi: true });

// Every way a relay call can end with no usable reply and no person-needed flag.
const GAPS = {
  "empty string": () => { fake.reply = { reply: { text: "" } }; },
  "whitespace only": () => { fake.reply = { reply: { text: "  \n\t " } }; },
  "null reply, nothing else": () => { fake.reply = { reply: null }; },
  "missing reply field": () => { fake.reply = { handledBy: "ai" }; },
  "reply is a bare string": () => { fake.reply = { reply: "hello" }; },
  "unknown suppress reason": () => { fake.reply = { reply: null, suppressed: "something_new" }; },
  "200 with invalid JSON": () => { fake.raw = "<html>oops"; },
  "200 with JSON null": () => { fake.raw = "null"; },
  "whitespace reply WITH needsHuman": () => { fake.reply = { reply: { text: "   " }, needsHuman: true }; },
};

for (const [name, arrange] of Object.entries(GAPS)) {
  test(`gap: ${name} -> handed to a person once, credit refunded, nothing blank posted`, async () => {
    const w = await setup();
    arrange();
    const { r, io } = await ask(w, "hello there");
    assert.equal(r.handled, false, "visitor gets the standard waiting message via the handler");
    const c = await convoOf(w);
    assert.equal(c.status, "pending"); assert.ok(c.aiHandoffAt); assert.equal(c.aiHandled, false);
    notifiedOnce(name);
    assert.ok(io.emitted.some((e) => e.event === "conversation:updated" && e.payload.needsHuman));
    assert.equal(await AI_KINDS(w), 0, "no blank or fallback AI message");
    assert.equal(await credits().getBalance(w.tenantId), 5, "credit refunded");
    // a retry / second visitor message after the handoff: no AI call, no credit, no second pair
    fake.requests.length = 0;
    fake.reply = { reply: { text: "Delivery takes 2 days." } }; fake.raw = null;
    const again = await ask(w, "hello??");
    assert.equal(again.r.handled, false);
    assert.equal(await AI_KINDS(w), 0);
    assert.equal(await credits().getBalance(w.tenantId), 5);
    notifiedOnce(`${name} after handoff`);
  });
}

test("gap: network failure hands back once and refunds (visitor gets the fallback as before)", async () => {
  const w = await setup();
  fake.drop = true;
  const { r } = await ask(w, "hello there");
  assert.equal(r.kind, "fallback");
  notifiedOnce("network"); assert.equal(await credits().getBalance(w.tenantId), 5);
  assert.equal(await AI_KINDS(w), 1);
});

test("gap: a throw after the credit is reserved refunds and hands back once", async () => {
  const w = await setup();
  fake.reply = { reply: { text: "Delivery takes 2 days." } };
  const Msg = M.Message(); const orig = Msg.create;
  Msg.create = async () => { throw new Error("db down"); };
  let res;
  try { res = (await ask(w, "how long is delivery?")).r; } finally { Msg.create = orig; }
  assert.equal(res.handled, false);
  notifiedOnce("post failure");
  assert.equal(await credits().getBalance(w.tenantId), 5, "credit refunded");
  assert.equal((await convoOf(w)).status, "pending");
});

test("gap: concurrent retries of the same empty reply notify once", async () => {
  const w = await setup();
  fake.reply = { reply: null };
  const o = orchestrator(); const io = createFakeIo();
  await Promise.all([1, 2, 3].map(() => o.maybeReply({ io, property: w.property, conversationId: w.convo._id, content: "hi", agentOnline: false })));
  notifiedOnce("concurrent");
  assert.equal(await credits().getBalance(w.tenantId), 5);
});

test("gap: first message already sent the New chat pair -> handback sends no second pair", async () => {
  const w = await setup();
  fake.reply = { reply: null };
  const { r } = await ask(w, "hello there", { agentsNotified: true });
  assert.equal(r.handled, false);
  assert.equal(sent.mail.length, 0); assert.equal(sent.push.length, 0);
  const c = await convoOf(w);
  assert.equal(c.status, "pending"); assert.ok(c.aiHandoffAt);
});

// ── unchanged paths ──
test("unchanged: successful reply posts, consumes credit, no notification", async () => {
  const w = await setup();
  fake.reply = { reply: { text: "Delivery takes 2 days." } };
  const { r } = await ask(w, "how long is delivery?");
  assert.deepEqual(r, { handled: true, kind: "answer" });
  assert.equal(await credits().getBalance(w.tenantId), 4);
  assert.equal(sent.mail.length + sent.push.length, 0);
  assert.equal((await convoOf(w)).aiHandoffAt ?? null, null);
});

test("unchanged: ai_paused (needsHuman) hands back once, refunds, posts nothing", async () => {
  const w = await setup();
  fake.reply = { reply: null, suppressed: "ai_paused", needsHuman: true };
  const { r } = await ask(w, "hello");
  assert.deepEqual(r, { handled: false, reason: "ai_paused" });
  notifiedOnce("ai_paused"); assert.equal(await AI_KINDS(w), 0);
  assert.equal(await credits().getBalance(w.tenantId), 5);
});

test("unchanged: needsHuman with reply text posts it and hands back once", async () => {
  const w = await setup();
  fake.reply = { reply: { text: "A person will reply soon." }, needsHuman: true };
  const { r } = await ask(w, "refund");
  assert.equal(r.kind, "answer"); notifiedOnce("needsHuman"); assert.equal(await AI_KINDS(w), 1);
});

test("unchanged: known suppress reasons without needsHuman stay quiet (agent_online, cap_reached, outside_hours)", async () => {
  for (const s of ["agent_online", "cap_reached", "outside_hours"]) {
    const w = await setup();
    fake.reply = { reply: null, suppressed: s };
    const { r } = await ask(w, "hello");
    assert.equal(r.reason, s);
    assert.equal(sent.mail.length + sent.push.length, 0, s);
    assert.equal((await convoOf(w)).status, "open", s);
    assert.equal(await credits().getBalance(w.tenantId), 5);
  }
});

test("unchanged: agent online records the message only", async () => {
  const w = await setup();
  const { r } = await ask(w, "hello", { agentOnline: true });
  assert.deepEqual(r, { handled: false, reason: "agent_online" });
  await new Promise((res) => setTimeout(res, 150));
  assert.equal(sent.mail.length + sent.push.length, 0);
  assert.equal(await credits().getBalance(w.tenantId), 5);
});

test("unchanged: second visitor message after a needsHuman handoff sends nothing", async () => {
  const w = await setup();
  fake.reply = { reply: null, needsHuman: true, suppressed: "needs_human" };
  await ask(w, "refund"); notifiedOnce("first");
  fake.reply = { reply: null, suppressed: "human_taken_over", needsHuman: true };
  await ask(w, "hello??"); notifiedOnce("second");
  assert.equal(await credits().getBalance(w.tenantId), 5);
});

test("AI agent mode: empty reply hands back once", async () => {
  const w = await setup({ aiMode: true });
  fake.reply = { reply: { text: " " } };
  await ask(w, "hello there");
  notifiedOnce("aiMode"); const c = await convoOf(w);
  assert.equal(c.status, "pending"); assert.equal(c.aiHandled, false);
});
