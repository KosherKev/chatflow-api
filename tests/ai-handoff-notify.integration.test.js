/**
 * Every AI -> person handoff path notifies agents (push + email) exactly once. Fake Helply + fake model, in-memory Mongo.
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

const TEST_PORT = 58763;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-handoff";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-handoff";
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
  process.env.MONGO_URI = mongod.getUri("chatflow_handoff_test");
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

for (const aiMode of [false, true]) {
  const mode = aiMode ? "AI agent mode" : "normal mode";

  test(`Helply needsHuman WITH reply text notifies once (${mode})`, async () => {
    const w = await setup({ aiMode });
    fake.reply = { reply: { text: "A person will reply soon." }, needsHuman: true };
    const { io } = await ask(w, "I want a refund");
    notifiedOnce("needsHuman+text"); checkPush(w);
    const c = await convoOf(w);
    assert.equal(c.status, "pending"); assert.equal(c.aiHandled, false); assert.ok(c.aiHandoffAt);
    assert.ok(io.emitted.some((e) => e.event === "conversation:updated" && e.payload.needsHuman && e.payload.status === "pending"));
  });

  test(`Helply needsHuman WITHOUT reply text notifies once (${mode})`, async () => {
    const w = await setup({ aiMode });
    fake.reply = { reply: null, needsHuman: true, suppressed: "needs_human" };
    await ask(w, "I want a refund");
    notifiedOnce("needsHuman no text");
  });

  test(`Helply failure fallback notifies once (${mode})`, async () => {
    const w = await setup({ aiMode });
    fake.status = 503;
    await ask(w, "hello there");
    notifiedOnce("helply error");
    assert.equal((await convoOf(w)).status, "pending");
  });

  test(`built-in: nothing found in the knowledge base notifies once (${mode})`, async () => {
    const w = await setup({ link: false, aiMode, knowledge: false });
    await M.Property().updateOne({ _id: w.property._id }, { "settings.aiAutoReply.fallbackMessage": "A person will follow up." });
    w.property = await M.Property().findById(w.property._id);
    await ask(w, "Can you build me a custom spaceship?");
    notifiedOnce("no excerpts");
    assert.equal((await convoOf(w)).status, "pending");
  });

  test(`built-in: visitor asks for a human notifies once (${mode})`, async () => {
    const w = await setup({ link: false, aiMode, knowledge: true });
    await ask(w, "I want to speak to a real person please");
    notifiedOnce("wants human");
    assert.equal(fakeAi.calls.length, 0, "no model call, no credit");
  });

  test(`built-in: model says it cannot answer notifies once (${mode})`, async () => {
    const w = await setup({ link: false, aiMode, knowledge: true });
    fakeAi.script(() => ({ text: "[[NO_ANSWER]]" }));
    await ask(w, "Do you ship to Accra and is delivery free?");
    notifiedOnce("model noAnswer");
  });

  test(`built-in: model failure/timeout notifies once (${mode})`, async () => {
    const w = await setup({ link: false, aiMode, knowledge: true });
    fakeAi.script(() => { throw new Error("timeout"); });
    const { r } = await ask(w, "Do you ship to Accra and is delivery free?");
    assert.equal(r.reason, "error");
    notifiedOnce("model error");
    assert.equal(await credits().getBalance(w.tenantId), 5, "credit refunded");
  });

  test(`no credits notifies once (${mode})`, async () => {
    const w = await setup({ aiMode, balance: 0 });
    const { r } = await ask(w, "hello there");
    assert.equal(r.reason, "no_credits");
    notifiedOnce("no credits");
  });
}

test("repeated handoffs for the same chat notify only once; a person replying re-arms it", async () => {
  const w = await setup();
  fake.reply = { reply: null, needsHuman: true };
  await ask(w, "refund please"); await ask(w, "refund please?"); await ask(w, "hello??");
  notifiedOnce("repeat");
  // a person replies, then the AI hands over again later
  const r = await request(app).post("/api/v1/messages").set("Authorization", `Bearer ${w.token}`).send({ conversationId: String(w.convo._id), content: "Hi, Ama here" });
  assert.ok(r.status < 300, r.text);
  assert.equal((await convoOf(w)).aiHandoffAt, null);
  await ask(w, "refund again");
  assert.equal(sent.push.length, 2);
});

test("concurrent handoffs notify once", async () => {
  const w = await setup();
  const io = createFakeIo();
  const o = require("../src/services/aiReply.orchestrator");
  fake.reply = { reply: null, needsHuman: true };
  await Promise.all([1, 2, 3].map((i) => o.maybeReply({ io, property: w.property, conversationId: w.convo._id, content: `refund ${i}`, agentOnline: false })));
  assert.ok(sent.push.length <= 1 && sent.mail.length <= 1);
  assert.equal(sent.push.length, 1);
});

test("an ordinary AI answer does not notify", async () => {
  const w = await setup({ link: false, knowledge: true });
  const { r } = await ask(w, "Do you ship to Accra and is delivery free?");
  assert.equal(r.kind, "answer");
  assert.equal(sent.mail.length, 0); assert.equal(sent.push.length, 0);
  const hw = await setup();
  fake.reply = { reply: { text: "Delivery takes 2 days." } };
  await ask(hw, "how long is delivery?");
  assert.equal(sent.push.length, 0);
});

test("a closed chat is not announced", async () => {
  const w = await setup();
  await M.Conversation().updateOne({ _id: w.convo._id }, { status: "closed" });
  fake.reply = { reply: null, needsHuman: true };
  await ask(w, "refund");
  assert.equal(sent.push.length, 0);
});
