/**
 * Flood control on the public visitor surface: visitor:message (socket), the REST
 * send path, new-conversation creation, agent notifications (email/push), payload
 * size and typing/presence events. Each test states the SECURE behaviour and was
 * run against the unfixed code first (see PROGRESS.md). Run with: npm test
 */
const test = require("node:test");
const { serverPort } = require("./helpers/serverPort");
const assert = require("node:assert/strict");
const path = require("node:path");

let MongoMemoryServer;
try {
  ({ MongoMemoryServer } = require("mongodb-memory-server"));
} catch {
  console.error("mongodb-memory-server not installed — run `npm install` (devDependencies) first.");
  process.exit(1);
}

const TEST_PORT = 58748;
process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-flood";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-flood";
process.env.JWT_ACCESS_EXPIRES = "15m";
process.env.JWT_REFRESH_EXPIRES = "7d";
process.env.APP_URL = `http://localhost:${TEST_PORT}`;
process.env.APP_NAME = "ChatFlow";
process.env.EMAIL_SERVICE_URL = "http://127.0.0.1:1";
process.env.EMAIL_API_KEY = "test";
process.env.TRUST_PROXY = "loopback";
process.env.RATE_LIMIT_AUTH_WINDOW_MS = "60000";
process.env.RATE_LIMIT_AUTH_MAX = "100000";
process.env.RATE_LIMIT_GENERAL_WINDOW_MS = "60000";
process.env.RATE_LIMIT_GENERAL_MAX = "100000";
process.env.RATE_LIMIT_VISITOR_MAX = "100000";
// Small limits so the tests run in seconds (defaults are in floodControl.service).
process.env.VISITOR_MSG_BURST = "5";
process.env.VISITOR_MSG_PER_MIN = "60";        // 1 token / second
process.env.VISITOR_NEWCONV_BURST = "2";
process.env.VISITOR_NEWCONV_PER_HOUR = "1";    // effectively no refill during a test
process.env.PROPERTY_MSG_BURST = "8";
process.env.PROPERTY_MSG_PER_MIN = "1";
process.env.SOCKET_EVENT_BURST = "10";
process.env.SOCKET_EVENT_PER_SEC = "1";
// Pin the agent-notification cooldown: dotenv doesn't override vars that are already set,
// so without this a developer .env with NOTIFY_COOLDOWN_MS=0 silently disables the guard under test.
process.env.NOTIFY_COOLDOWN_MS = String(5 * 60 * 1000);

const { io: Client } = require("socket.io-client");
let mongod, app, request, mongoose;

test.before(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_flood_test");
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
});
test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
  setImmediate(() => process.exit(0));
});

const M = {
  Tenant: () => require("../src/models/Tenant"), Agent: () => require("../src/models/Agent"),
  Visitor: () => require("../src/models/Visitor"), Conversation: () => require("../src/models/Conversation"),
  Message: () => require("../src/models/Message"),
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function newProperty() {
  const email = `own-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const reg = await request(app).post("/api/v1/auth/register").send({ name: "Owner", email, password: "correcthorse1" });
  const token = reg.body.data.accessToken, tenantId = reg.body.data.tenant._id;
  const pr = await request(app).post("/api/v1/properties").set("Authorization", `Bearer ${token}`).send({ name: "Shop" });
  return { token, tenantId, propertyId: pr.body.data.property._id, widgetId: pr.body.data.property.widgetId };
}
async function newVisitor(p) {
  const r = await request(app).post("/api/v1/widget/visitor").send({ widgetId: p.widgetId });
  assert.equal(r.status, 200, r.text);
  const doc = await M.Visitor().findOne({ visitorId: r.body.data.visitor.visitorId });
  return { visitorId: doc.visitorId, token: r.body.data.visitorToken, doc };
}
const openConvo = (p, v) => M.Conversation().create({ visitorId: v.doc._id, propertyId: p.propertyId, tenantId: p.tenantId, status: "open", subject: "existing" });
const connect = (token) => new Promise((resolve, reject) => {
  const s = Client(`http://[::1]:${serverPort()}`, { auth: { token }, transports: ["websocket"], reconnection: false });
  s.on("connect", () => resolve(s));
  s.on("connect_error", (e) => reject(new Error(e.message)));
  setTimeout(() => reject(new Error("connect timeout")), 5000);
});
const stored = (p) => M.Message().countDocuments({ tenantId: p.tenantId, senderType: "visitor" });
const spyOn = (mod, fn) => { const calls = []; const saved = mod[fn]; mod[fn] = (...a) => { calls.push(a); return Promise.resolve({ ok: true }); }; return { calls, restore: () => { mod[fn] = saved; } }; };

// ─── unit: the bucket ──────────────────────────────────────────────────────

test("token bucket: burst, refill over time, independent keys, retryAfter, bounded memory", () => {
  const { take, forget, _size, _reset } = require("../src/services/floodControl.service");
  _reset();
  const cfg = { capacity: 3, perSecond: 1 };
  const t0 = 1_000_000;
  assert.deepEqual([take("a", cfg, t0).ok, take("a", cfg, t0).ok, take("a", cfg, t0).ok], [true, true, true]);
  const denied = take("a", cfg, t0);
  assert.equal(denied.ok, false);
  assert.ok(denied.retryAfterMs > 0 && denied.retryAfterMs <= 1000);
  assert.equal(take("b", cfg, t0).ok, true, "keys are independent");
  assert.equal(take("a", cfg, t0 + 1000).ok, true, "one token refilled after a second");
  assert.equal(take("a", cfg, t0 + 1000).ok, false);
  assert.equal(take("a", cfg, t0 + 60_000).ok, true);
  // refill never exceeds capacity
  take("c", cfg, t0); take("c", cfg, t0 + 3_600_000);
  assert.deepEqual([take("c", cfg, t0 + 3_600_000).ok, take("c", cfg, t0 + 3_600_000).ok, take("c", cfg, t0 + 3_600_000).ok], [true, true, false]);
  forget("a"); assert.equal(take("a", cfg, t0).ok, true);
  // idle entries are swept so the map can't grow forever
  _reset();
  for (let i = 0; i < 20000; i++) take(`k${i}`, cfg, t0);
  take("late", cfg, t0 + 3 * 3_600_000);
  assert.ok(_size() < 20000, `expected idle keys to be swept, size=${_size()}`);
});

// ─── visitor:message ───────────────────────────────────────────────────────

test("a flood of visitor:message is cut off at the burst; the visitor is told why", async () => {
  const p = await newProperty();
  const v = await newVisitor(p);
  const convo = await openConvo(p, v);
  const s = await connect(v.token);
  const rejected = [];
  s.on("visitor:message_rejected", (d) => rejected.push(d));
  for (let i = 0; i < 40; i++) s.emit("visitor:message", { content: `spam ${i}`, widgetId: p.widgetId, conversationId: String(convo._id), clientId: `cf_temp_${i}` });
  await wait(1200);
  const n = await stored(p);
  assert.ok(n >= 5 && n <= 7, `expected about the burst (5) to be stored, got ${n}`);
  assert.ok(rejected.length >= 30, `expected the rest to be rejected, got ${rejected.length}`);
  assert.equal(rejected[0].reason, "rate_limited");
  assert.ok(rejected[0].retryAfterMs > 0);
  assert.match(rejected[0].clientId, /^cf_temp_\d+$/, "the widget's temp id is echoed so it can un-render that exact bubble");
  const accepted = new Set((await M.Message().find({ tenantId: p.tenantId }).select("content")).map((m) => m.content));
  for (const r of rejected) assert.ok(!accepted.has(`spam ${r.clientId.replace("cf_temp_", "")}`), "a rejected message must not also have been stored");
  s.close();
});

test("the limit follows the VISITOR, not the connection: reconnecting doesn't reset it", async () => {
  const p = await newProperty();
  const v = await newVisitor(p);
  const convo = await openConvo(p, v);
  const flood = async () => {
    const s = await connect(v.token);
    for (let i = 0; i < 10; i++) s.emit("visitor:message", { content: `x${i}`, widgetId: p.widgetId, conversationId: String(convo._id) });
    await wait(700);
    s.close();
  };
  await flood();
  const afterFirst = await stored(p);
  await flood(); // fresh socket, same visitor, immediately
  const afterSecond = await stored(p);
  assert.ok(afterSecond - afterFirst <= 2, `a new connection got ${afterSecond - afterFirst} more messages through`);
});

test("it recovers: after a pause the visitor can send again, and a normal-paced chat is never throttled", async () => {
  const p = await newProperty();
  const v = await newVisitor(p);
  const convo = await openConvo(p, v);
  const s = await connect(v.token);
  for (let i = 0; i < 12; i++) s.emit("visitor:message", { content: `burst ${i}`, widgetId: p.widgetId, conversationId: String(convo._id) });
  await wait(300);
  const before = await stored(p);
  await wait(2200); // ~2 tokens back
  s.emit("visitor:message", { content: "after the pause", widgetId: p.widgetId, conversationId: String(convo._id) });
  await wait(300);
  assert.equal(await stored(p), before + 1);
  s.close();

  const p2 = await newProperty();
  const v2 = await newVisitor(p2);
  const c2 = await openConvo(p2, v2);
  const s2 = await connect(v2.token);
  const rej = [];
  s2.on("visitor:message_rejected", (d) => rej.push(d));
  for (let i = 0; i < 6; i++) { s2.emit("visitor:message", { content: `human ${i}`, widgetId: p2.widgetId, conversationId: String(c2._id) }); await wait(1100); }
  assert.deepEqual(rej, [], "a visitor typing at a human pace must never be throttled");
  assert.equal(await stored(p2), 6);
  s2.close();
});

test("one throttled visitor doesn't affect another visitor on the same property", async () => {
  const p = await newProperty();
  const a = await newVisitor(p), b = await newVisitor(p);
  const ca = await openConvo(p, a), cb = await openConvo(p, b);
  const sa = await connect(a.token), sb = await connect(b.token);
  for (let i = 0; i < 15; i++) sa.emit("visitor:message", { content: `a${i}`, widgetId: p.widgetId, conversationId: String(ca._id) });
  await wait(300);
  sb.emit("visitor:message", { content: "b is fine", widgetId: p.widgetId, conversationId: String(cb._id) });
  await wait(300);
  assert.equal(await M.Message().countDocuments({ conversationId: cb._id }), 1);
  sa.close(); sb.close();
});

// ─── new conversations ─────────────────────────────────────────────────────

test("a visitor can't spawn a stream of new conversations (each one used to notify the whole tenant)", async () => {
  const p = await newProperty();
  const v = await newVisitor(p);
  const agent = await connect(p.token); // tenant token → owner agent socket
  const announced = [];
  agent.on("conversation:new", (d) => announced.push(d));
  agent.emit("agent:join");
  await wait(200);
  const s = await connect(v.token);
  const rejected = [];
  s.on("visitor:message_rejected", (d) => rejected.push(d));
  for (let i = 0; i < 5; i++) s.emit("visitor:message", { content: `new thread ${i}`, widgetId: p.widgetId }); // no conversationId
  await wait(800);
  const convos = await M.Conversation().countDocuments({ visitorId: v.doc._id });
  assert.ok(convos <= 2, `expected at most 2 new conversations, got ${convos}`);
  assert.ok(announced.length <= 2, `agents saw ${announced.length} conversation:new`);
  assert.ok(rejected.some((r) => r.reason === "too_many_conversations"), JSON.stringify(rejected));
  s.close(); agent.close();
});

// ─── notifications ─────────────────────────────────────────────────────────

test("agent email/push: once per conversation per cooldown, not once per message (mail-bomb guard)", async () => {
  const email = require("../src/services/email.service");
  const fcm = require("../src/services/fcm.service");
  const mail = spyOn(email, "sendNewConversationNotification");
  const push = spyOn(fcm, "sendNewConversationPush");
  try {
    const p = await newProperty();
    await M.Agent().create({ tenantId: p.tenantId, name: "Offline", email: `off-${Date.now()}@example.test`, role: "agent", status: "active", isOnline: false, fcmTokens: [{ token: "tok-1" }] });
    const v = await newVisitor(p);
    const s = await connect(v.token);
    s.emit("visitor:message", { content: "first message", widgetId: p.widgetId }); // creates the conversation
    await wait(400);
    const convo = await M.Conversation().findOne({ visitorId: v.doc._id });
    for (let i = 0; i < 4; i++) s.emit("visitor:message", { content: `follow-up ${i}`, widgetId: p.widgetId, conversationId: String(convo._id) });
    await wait(600);
    assert.equal(await M.Message().countDocuments({ conversationId: convo._id }), 5, "all five messages are stored");
    assert.equal(mail.calls.length, 1, `expected 1 email for the conversation, got ${mail.calls.length}`);
    assert.equal(push.calls.length, 1, `expected 1 push, got ${push.calls.length}`);

    // a second, separate conversation is a separate event and does notify
    const v2 = await newVisitor(p);
    const s2 = await connect(v2.token);
    s2.emit("visitor:message", { content: "someone else", widgetId: p.widgetId });
    await wait(500);
    assert.equal(mail.calls.length, 2);
    s.close(); s2.close();
  } finally { mail.restore(); push.restore(); }
});

test("agent notifications resume once the cooldown has passed (a later message in the same chat still reaches offline agents)", async () => {
  const email = require("../src/services/email.service");
  const mail = spyOn(email, "sendNewConversationNotification");
  try {
    const p = await newProperty();
    await M.Agent().create({ tenantId: p.tenantId, name: "Offline", email: `off2-${Date.now()}@example.test`, role: "agent", status: "active", isOnline: false });
    const v = await newVisitor(p);
    const s = await connect(v.token);
    s.emit("visitor:message", { content: "hello", widgetId: p.widgetId });
    await wait(400);
    const convo = await M.Conversation().findOne({ visitorId: v.doc._id });
    await M.Conversation().collection.updateOne({ _id: convo._id }, { $set: { lastAgentNotifiedAt: new Date(Date.now() - 60 * 60 * 1000) } }); // an hour ago
    s.emit("visitor:message", { content: "still waiting?", widgetId: p.widgetId, conversationId: String(convo._id) });
    await wait(500);
    assert.equal(mail.calls.length, 2);
    s.close();
  } finally { mail.restore(); }
});

test("push notification shows the latest message, not the conversation's stale opening subject, and carries a real badge count", async () => {
  const fcm = require("../src/services/fcm.service");
  const push = spyOn(fcm, "sendNewConversationPush");
  try {
    const p = await newProperty();
    await M.Agent().create({ tenantId: p.tenantId, name: "Offline", email: `off3-${Date.now()}@example.test`, role: "agent", status: "active", isOnline: false, fcmTokens: [{ token: "tok-badge" }] });
    const v = await newVisitor(p);
    const s = await connect(v.token);
    s.emit("visitor:message", { content: "first message", widgetId: p.widgetId });
    await wait(400);
    const convo = await M.Conversation().findOne({ visitorId: v.doc._id });
    assert.equal(push.calls.length, 1);
    assert.equal(push.calls[0][2], "first message", "a brand-new conversation shows its own opening message");
    assert.ok(push.calls[0][4] >= 1, `badge count should count the just-created pending conversation, got ${push.calls[0][4]}`);

    // Force the cooldown to have lapsed so the next message notifies again.
    await M.Conversation().collection.updateOne({ _id: convo._id }, { $set: { lastAgentNotifiedAt: new Date(Date.now() - 60 * 60 * 1000) } });
    s.emit("visitor:message", { content: "actually, do you deliver to Kumasi?", widgetId: p.widgetId, conversationId: String(convo._id) });
    await wait(500);

    assert.equal(push.calls.length, 2);
    assert.equal(push.calls[1][2], "actually, do you deliver to Kumasi?", "a follow-up notification must show the LATEST message, not convo.subject");
    s.close();
  } finally { push.restore(); }
});

test("push to an assigned-but-offline agent includes the property name and a real badge count", async () => {
  const fcm = require("../src/services/fcm.service");
  const push = spyOn(fcm, "sendNewMessagePush");
  try {
    const p = await newProperty();
    const v = await newVisitor(p);
    const agentDoc = await M.Agent().create({ tenantId: p.tenantId, name: "Assignee", email: `assignee-${Date.now()}@example.test`, role: "agent", status: "active", isOnline: false, fcmTokens: [{ token: "tok-assigned" }] });
    const convo = await M.Conversation().create({ visitorId: v.doc._id, propertyId: p.propertyId, tenantId: p.tenantId, status: "open", subject: "existing", assignedAgentId: agentDoc._id });
    const s = await connect(v.token);
    s.emit("visitor:message", { content: "are you still there?", widgetId: p.widgetId, conversationId: String(convo._id) });
    await wait(500);
    assert.equal(push.calls.length, 1);
    const [, , , messagePreview, , propertyName, badgeCount] = push.calls[0];
    assert.equal(messagePreview, "are you still there?");
    assert.equal(propertyName, "Shop", "newProperty() names the property Shop");
    assert.ok(badgeCount >= 1);
    s.close();
  } finally { push.restore(); }
});

// ─── size ──────────────────────────────────────────────────────────────────

test("oversize messages are rejected up front; an enormous payload drops the connection instead of being buffered", async () => {
  const p = await newProperty();
  const v = await newVisitor(p);
  const convo = await openConvo(p, v);
  const s = await connect(v.token);
  const rejected = [];
  s.on("visitor:message_rejected", (d) => rejected.push(d));
  s.emit("visitor:message", { content: "x".repeat(6000), widgetId: p.widgetId, conversationId: String(convo._id) });
  await wait(400);
  assert.equal(await stored(p), 0);
  assert.equal(rejected[0]?.reason, "too_long");

  let closed = false;
  s.on("disconnect", () => { closed = true; });
  s.emit("visitor:message", { content: "y".repeat(300 * 1024), widgetId: p.widgetId, conversationId: String(convo._id) });
  await wait(1000);
  assert.ok(closed, "a 300 KB frame should have been refused by the socket server");
  assert.equal(await stored(p), 0);
});

// ─── many visitors, one property ───────────────────────────────────────────

test("backstop: many minted visitors can't collectively flood one property", async () => {
  const p = await newProperty();
  const sockets = [];
  for (let i = 0; i < 4; i++) {
    const v = await newVisitor(p);
    const convo = await openConvo(p, v);
    sockets.push({ s: await connect(v.token), convo });
  }
  for (const { s, convo } of sockets) for (let i = 0; i < 4; i++) s.emit("visitor:message", { content: `swarm ${i}`, widgetId: p.widgetId, conversationId: String(convo._id) });
  await wait(1000);
  const n = await stored(p);
  assert.ok(n <= 9, `16 attempted, property burst is 8 → expected ≤ 9 stored, got ${n}`);
  assert.ok(n >= 8, `expected the burst to be honoured, got ${n}`);
  sockets.forEach(({ s }) => s.close());
});

// ─── typing / presence ─────────────────────────────────────────────────────

test("typing / presence events are throttled per connection so they can't flood agents", async () => {
  const p = await newProperty();
  const v = await newVisitor(p);
  const convo = await openConvo(p, v);
  const agent = await connect(p.token);
  agent.emit("agent:join");
  await wait(150);
  agent.emit("agent:join_conversation", { conversationId: String(convo._id) });
  await wait(150);
  let typing = 0;
  agent.on("visitor:typing", () => { typing += 1; });
  const s = await connect(v.token);
  s.emit("visitor:join", { conversationId: String(convo._id) });
  await wait(150);
  for (let i = 0; i < 200; i++) s.emit("visitor:typing", { conversationId: String(convo._id), isTyping: true });
  await wait(600);
  assert.ok(typing >= 1 && typing <= 12, `agent received ${typing} typing events from 200`);
  s.close(); agent.close();
});

// ─── REST send path ────────────────────────────────────────────────────────

test("the REST send path shares the per-visitor limit (429), and can't be used to bypass the socket limit", async () => {
  const p = await newProperty();
  const v = await newVisitor(p);
  const convo = await openConvo(p, v);
  const codes = [];
  for (let i = 0; i < 15; i++) {
    const r = await request(app).post("/api/v1/messages").set("Authorization", `Bearer ${v.token}`).send({ conversationId: String(convo._id), content: `rest ${i}` });
    codes.push(r.status);
  }
  assert.ok(codes.filter((c) => c === 201).length <= 7, `codes: ${codes}`);
  assert.ok(codes.includes(429), `codes: ${codes}`);
  const n = await stored(p);
  assert.ok(n <= 7, `stored ${n}`);
});
