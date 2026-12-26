/**
 * Security pass on the public visitor surface: POST /widget/visitor, the visitor
 * token, the domain restriction and the visitor socket. Each test states the
 * SECURE behaviour; several failed against the code before the fixes (see
 * PROGRESS.md). Run with: npm test
 */
const test = require("node:test");
const { serverPort } = require("./helpers/serverPort");
const assert = require("node:assert/strict");
const path = require("node:path");
const jwt = require("jsonwebtoken");

let MongoMemoryServer;
try {
  ({ MongoMemoryServer } = require("mongodb-memory-server"));
} catch {
  console.error("mongodb-memory-server not installed — run `npm install` (devDependencies) first.");
  process.exit(1);
}

const TEST_PORT = 58743;
process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-visitor-sec";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-visitor-sec";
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
process.env.RATE_LIMIT_GENERAL_MAX = "100000";
process.env.RATE_LIMIT_VISITOR_MAX = "1000"; // raised by the rate-limit test only

const { io: SocketClient } = require("socket.io-client");
const DAY = 24 * 60 * 60 * 1000;
let mongod, app, request, mongoose;

test.before(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_visitor_sec_test");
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
  Tenant: () => require("../src/models/Tenant"), Property: () => require("../src/models/Property"),
  Visitor: () => require("../src/models/Visitor"), Conversation: () => require("../src/models/Conversation"),
  Message: () => require("../src/models/Message"),
};

async function newProperty({ pro = false, domain = null, restrict = false } = {}) {
  const email = `own-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const reg = await request(app).post("/api/v1/auth/register").send({ name: "Owner", email, password: "correcthorse1" });
  const token = reg.body.data.accessToken, tenantId = reg.body.data.tenant._id;
  if (pro) await M.Tenant().findByIdAndUpdate(tenantId, { plan: "pro", planExpiresAt: new Date(Date.now() + 30 * DAY) });
  const pr = await request(app).post("/api/v1/properties").set("Authorization", `Bearer ${token}`).send({ name: "Shop" });
  const property = pr.body.data.property;
  if (domain) await M.Property().findByIdAndUpdate(property._id, { domain, "settings.domainRestrictionEnabled": restrict });
  return { token, tenantId, propertyId: property._id, widgetId: property.widgetId };
}
const register = (body, headers = {}) => request(app).post("/api/v1/widget/visitor").set(headers).send(body);
// A "victim": a real visitor with a conversation, name and email.
async function victim(p) {
  const r = await register({ widgetId: p.widgetId, metadata: { name: "Victim", email: "victim@example.test" } });
  assert.equal(r.status, 200, r.text);
  const v = await M.Visitor().findOne({ visitorId: r.body.data.visitor.visitorId });
  await M.Conversation().create({ visitorId: v._id, propertyId: p.propertyId, tenantId: p.tenantId, status: "pending", subject: "secret order" });
  return { visitorId: v.visitorId, token: r.body.data.visitorToken, doc: v };
}
const meta = async (visitorId) => (await M.Visitor().findOne({ visitorId })).metadata;

// ─── 1. bare visitorId must not be a credential ────────────────────────────

test("a bare visitorId (no token) does NOT resume someone else's session or hand out their token", async () => {
  const p = await newProperty();
  const v = await victim(p);
  const r = await register({ widgetId: p.widgetId, visitorId: v.visitorId });
  assert.equal(r.status, 200);
  assert.notEqual(r.body.data.visitor.visitorId, v.visitorId, "must be a fresh identity, not the victim's");
  assert.equal(r.body.data.visitor.isReturning, false);
  assert.equal(r.body.data.existingConversation, null, "the victim's conversation must not leak");
  const decoded = jwt.verify(r.body.data.visitorToken, process.env.JWT_ACCESS_SECRET);
  assert.notEqual(decoded.visitorId, v.visitorId);
});

test("NoSQL operator injection: visitorId {$ne:null} / {$regex} can't select another visitor", async () => {
  const p = await newProperty();
  const v = await victim(p);
  for (const evil of [{ $ne: null }, { $regex: ".*" }, { $gt: "" }]) {
    const r = await register({ widgetId: p.widgetId, visitorId: evil });
    assert.ok([200, 400].includes(r.status), `status ${r.status} for ${JSON.stringify(evil)}`);
    if (r.status === 200) {
      assert.notEqual(r.body.data.visitor.visitorId, v.visitorId, `operator ${JSON.stringify(evil)} took over a visitor`);
      assert.equal(r.body.data.visitor.isReturning, false);
    }
  }
  assert.equal((await meta(v.visitorId)).name, "Victim");
});

test("NoSQL operator injection on widgetId is rejected (400), not matched against any property", async () => {
  const p = await newProperty();
  for (const evil of [{ $ne: null }, { $regex: "^cf_" }, ["a"], 12345, "x".repeat(200)]) {
    const r = await register({ widgetId: evil });
    assert.equal(r.status, 400, `widgetId ${JSON.stringify(evil).slice(0, 30)} -> ${r.status}`);
  }
  assert.equal((await register({ widgetId: p.widgetId })).status, 200);
});

test("a stranger who knows a visitorId can't overwrite that visitor's name/email", async () => {
  const p = await newProperty();
  const v = await victim(p);
  await register({ widgetId: p.widgetId, visitorId: v.visitorId, metadata: { name: "HACKED", email: "evil@example.test" } });
  assert.deepEqual({ n: (await meta(v.visitorId)).name, e: (await meta(v.visitorId)).email }, { n: "Victim", e: "victim@example.test" });
});

test("the client can't choose a new visitor's id: unknown/other-property ids give a server-generated one, never a 500", async () => {
  const a = await newProperty();
  const b = await newProperty();
  const va = await victim(a);
  const r1 = await register({ widgetId: b.widgetId, visitorId: va.visitorId }); // id belongs to property A
  assert.equal(r1.status, 200, r1.text);
  assert.notEqual(r1.body.data.visitor.visitorId, va.visitorId);
  const r2 = await register({ widgetId: b.widgetId, visitorId: "attacker-chosen-id" });
  assert.equal(r2.status, 200);
  assert.match(r2.body.data.visitor.visitorId, /^v_[0-9a-f-]{36}$/);
  assert.equal(await M.Visitor().countDocuments({ visitorId: "attacker-chosen-id" }), 0);
});

// ─── 2. resuming with proof (the token) ────────────────────────────────────

test("resume works with the visitor's own token: same identity, existing conversation, metadata merge", async () => {
  const p = await newProperty();
  const v = await victim(p);
  const r = await register({ widgetId: p.widgetId, visitorId: v.visitorId, metadata: { name: "Real Name" } }, { Authorization: `Bearer ${v.token}` });
  assert.equal(r.status, 200);
  assert.equal(r.body.data.visitor.visitorId, v.visitorId);
  assert.equal(r.body.data.visitor.isReturning, true);
  assert.ok(r.body.data.existingConversation);
  assert.equal((await meta(v.visitorId)).name, "Real Name");
});

test("resume with an EXPIRED-but-genuine token works within the resume window (the widget's silent re-auth), not beyond it", async () => {
  const p = await newProperty();
  const v = await victim(p);
  const old = (daysAgo) => jwt.sign({ visitorId: v.visitorId, propertyId: String(p.propertyId), type: "visitor", iat: Math.floor((Date.now() - daysAgo * DAY) / 1000) },
    process.env.JWT_ACCESS_SECRET, { expiresIn: "30d" });
  const fresh = await register({ widgetId: p.widgetId, visitorId: v.visitorId }, { Authorization: `Bearer ${old(60)}` }); // expired 30 days ago
  assert.equal(fresh.body.data.visitor.visitorId, v.visitorId);
  const ancient = await register({ widgetId: p.widgetId, visitorId: v.visitorId }, { Authorization: `Bearer ${old(400)}` });
  assert.notEqual(ancient.body.data.visitor.visitorId, v.visitorId, "far past the window: start a new identity");
});

test("tokens that don't prove ownership are ignored: forged, wrong secret, wrong type, other property, mismatched visitorId", async () => {
  const p = await newProperty();
  const other = await newProperty();
  const v = await victim(p);
  const vOther = await victim(other);
  const bad = {
    forged: jwt.sign({ visitorId: v.visitorId, propertyId: String(p.propertyId), type: "visitor" }, "wrong-secret"),
    wrongType: jwt.sign({ visitorId: v.visitorId, propertyId: String(p.propertyId), type: "agent" }, process.env.JWT_ACCESS_SECRET),
    otherProperty: vOther.token, // genuine token, but for another property
    garbage: "not.a.jwt",
    noneAlg: Buffer.from('{"alg":"none","typ":"JWT"}').toString("base64url") + "." + Buffer.from(JSON.stringify({ visitorId: v.visitorId, propertyId: String(p.propertyId), type: "visitor" })).toString("base64url") + ".",
  };
  for (const [name, tok] of Object.entries(bad)) {
    const r = await register({ widgetId: p.widgetId, visitorId: v.visitorId }, { Authorization: `Bearer ${tok}` });
    assert.equal(r.status, 200, name);
    assert.notEqual(r.body.data.visitor.visitorId, v.visitorId, `${name}: must not resume the victim`);
  }
  // a genuine token of visitor X can't be used to resume visitor Y by sending Y's id
  const y = await victim(p);
  const r = await register({ widgetId: p.widgetId, visitorId: y.visitorId }, { Authorization: `Bearer ${v.token}` });
  assert.equal(r.body.data.visitor.visitorId, v.visitorId, "the TOKEN decides who you are, not the body");
});

test("pre-chat submit (audit F-20): re-registering WITH the token merges name/email into the SAME visitor and creates no second one; host-supplied details are stored and returned so the widget doesn't ask again", async () => {
  const p = await newProperty();
  const first = await register({ widgetId: p.widgetId });
  const { visitorId } = first.body.data.visitor;
  const token = first.body.data.visitorToken;
  const count = () => M.Visitor().countDocuments({ propertyId: p.propertyId });
  assert.equal(await count(), 1);

  const merged = await register({ widgetId: p.widgetId, visitorId, metadata: { name: "Kofi", email: "kofi@test.example" } }, { Authorization: `Bearer ${token}` });
  assert.equal(merged.body.data.visitor.visitorId, visitorId);
  assert.equal(await count(), 1, "the widget's pre-chat submit must not create a stray visitor");
  assert.deepEqual({ n: (await meta(visitorId)).name, e: (await meta(visitorId)).email }, { n: "Kofi", e: "kofi@test.example" });

  // Details supplied by the host system on first contact are stored and echoed back:
  // the widget skips its pre-chat card when any of name/email/phone comes back.
  const sys = await register({ widgetId: p.widgetId, metadata: { name: "Ama", phone: "+233201234567" } });
  assert.equal(sys.body.data.visitor.metadata.name, "Ama");
  assert.equal(sys.body.data.visitor.metadata.phone, "+233201234567");
  const onlyPhone = await register({ widgetId: p.widgetId, metadata: { phone: "+233209999999" } });
  assert.equal(onlyPhone.body.data.visitor.metadata.phone, "+233209999999");
  assert.equal(onlyPhone.body.data.visitor.metadata.name, null);
});

// ─── 3. input validation ───────────────────────────────────────────────────

test("browser / os / currentPage are validated, capped, and only http(s) page URLs are kept", async () => {
  const p = await newProperty();
  const r = await register({ widgetId: p.widgetId, browser: "B".repeat(5000), os: "O".repeat(5000), currentPage: "javascript:alert(1)" });
  assert.equal(r.status, 200);
  const v = await M.Visitor().findOne({ visitorId: r.body.data.visitor.visitorId });
  assert.ok(v.browser.length <= 300 && v.os.length <= 100);
  assert.equal(v.currentPage, null, "javascript: URLs are never stored");
  const ok = await register({ widgetId: p.widgetId, currentPage: "https://shop.example.test/cart?x=1" });
  assert.equal((await M.Visitor().findOne({ visitorId: ok.body.data.visitor.visitorId })).currentPage, "https://shop.example.test/cart?x=1");
  const long = await register({ widgetId: p.widgetId, currentPage: "https://x.test/" + "a".repeat(5000) });
  assert.ok((await M.Visitor().findOne({ visitorId: long.body.data.visitor.visitorId })).currentPage.length <= 2048);
  for (const bad of [{ browser: { a: 1 } }, { os: ["x"] }, { currentPage: { $ne: 1 } }]) {
    const r2 = await register({ widgetId: p.widgetId, ...bad });
    assert.ok([200, 400].includes(r2.status), JSON.stringify(bad) + " -> " + r2.status);
  }
});

// ─── 4. domain restriction really restricts ────────────────────────────────

test("domain restriction (Pro): /visitor enforces it (401, as init does), and lookalike origins don't pass a substring check", async () => {
  const p = await newProperty({ pro: true, domain: "https://shop.example.test", restrict: true });
  const call = (origin) => register({ widgetId: p.widgetId }, origin ? { Origin: origin } : {});
  assert.equal((await call("https://shop.example.test")).status, 200);
  assert.equal((await call("https://www.shop.example.test")).status, 200, "subdomains of the allowed host are fine");
  for (const evil of ["https://evil.test", "https://shop.example.test.evil.test", "https://evil.test/?u=shop.example.test", "https://notshop.example.test", "https://evil.test#shop.example.test", null]) {
    assert.equal((await call(evil)).status, 401, `origin ${evil} must be refused`); // same status initWidget always used
  }
  // init applies the same rule
  const init = (origin) => request(app).get(`/api/v1/widget/init/${p.widgetId}`).set(origin ? { Origin: origin } : {});
  assert.equal((await init("https://shop.example.test")).status, 200);
  assert.notEqual((await init("https://shop.example.test.evil.test")).status, 200);
});

test("domain restriction is off by default and for non-Pro tenants (no accidental lockout)", async () => {
  const free = await newProperty({ domain: "https://shop.example.test", restrict: true });
  assert.equal((await register({ widgetId: free.widgetId }, { Origin: "https://anything.test" })).status, 200);
  const off = await newProperty({ pro: true, domain: "https://shop.example.test", restrict: false });
  assert.equal((await register({ widgetId: off.widgetId }, { Origin: "https://anything.test" })).status, 200);
});

// ─── 5. abuse: unbounded visitor creation ──────────────────────────────────

test("creating new visitors is rate-limited per IP; resuming with a valid token is not counted", async () => {
  const p = await newProperty();
  const v = await victim(p);
  const saved = process.env.RATE_LIMIT_VISITOR_MAX;
  process.env.RATE_LIMIT_VISITOR_MAX = "5";
  try {
    // limiter reads the env at request time
    const codes = [];
    for (let i = 0; i < 12; i++) codes.push((await register({ widgetId: p.widgetId })).status);
    assert.ok(codes.includes(429), `expected a 429 in ${codes}`);
    assert.ok(codes.filter((c) => c === 200).length <= 6);
    const resumes = [];
    for (let i = 0; i < 12; i++) resumes.push((await register({ widgetId: p.widgetId, visitorId: v.visitorId }, { Authorization: `Bearer ${v.token}` })).status);
    assert.ok(resumes.every((c) => c === 200), `resumes were throttled: ${resumes}`);
  } finally { process.env.RATE_LIMIT_VISITOR_MAX = saved; }
});

// ─── 6. the token is not a general credential ──────────────────────────────

test("a visitor token can't call agent/tenant routes, nor another property's visitor routes", async () => {
  const p = await newProperty();
  const v = await victim(p);
  const H = { Authorization: `Bearer ${v.token}` };
  for (const url of ["/api/v1/conversations", "/api/v1/properties", "/api/v1/agents", "/api/v1/billing/plans", "/api/v1/tenant/profile"]) {
    const r = await request(app).get(url).set(H);
    assert.ok([401, 403, 404].includes(r.status), `${url} -> ${r.status}`);
  }
  // another visitor's conversation is not readable with this token
  const p2 = await newProperty();
  const v2 = await victim(p2);
  const c2 = await M.Conversation().findOne({ visitorId: v2.doc._id });
  const r = await request(app).get(`/api/v1/widget/conversations/${c2._id}/messages`).set(H);
  assert.equal(r.status, 404);
});

// ─── 7. socket ─────────────────────────────────────────────────────────────

const connect = (token, origin) => new Promise((resolve) => {
  const s = SocketClient(`http://[::1]:${serverPort()}`, { auth: { token }, transports: ["polling"], reconnection: false, extraHeaders: origin ? { Origin: origin } : {} });
  s.on("connect", () => resolve({ s, ok: true }));
  s.on("connect_error", (e) => { s.close(); resolve({ ok: false, message: e.message }); });
});

test("visitor socket: can't join another visitor's conversation", async () => {
  const p = await newProperty();
  const a = await victim(p);
  const b = await victim(p);
  const convB = await M.Conversation().findOne({ visitorId: b.doc._id });
  const { s } = await connect(a.token);
  const joined = [];
  s.on("visitor:joined", (d) => joined.push(String(d.conversationId)));
  s.emit("visitor:join", { conversationId: String(convB._id) });
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(joined, [], "joined a conversation that isn't theirs");
  s.close();
});

test("visitor socket: operator objects in payloads are inert (no join of others' rooms, no message created)", async () => {
  const p = await newProperty();
  const a = await victim(p);
  await victim(p); // another visitor with a conversation on the same property
  const own = await M.Conversation().findOne({ visitorId: a.doc._id });
  const { s } = await connect(a.token);
  const joined = [];
  s.on("visitor:joined", (d) => joined.push(String(d.conversationId)));
  s.emit("visitor:join", { conversationId: { $ne: null } });
  s.emit("visitor:message", { content: "hi", widgetId: { $ne: null } });
  s.emit("visitor:message", { content: { $ne: 1 }, widgetId: p.widgetId });
  s.emit("visitor:message", { content: "hi", widgetId: p.widgetId, conversationId: { $ne: null } });
  await new Promise((r) => setTimeout(r, 500));
  assert.ok(joined.every((id) => id === String(own._id)), `joined ${joined} — only the visitor's own conversation is acceptable`);
  const msgs = await M.Message().find({ tenantId: p.tenantId });
  assert.ok(msgs.every((m) => String(m.conversationId) === String(own._id)), "a message landed in someone else's conversation");
  s.close();
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const serverIo = () => require("../server.js").io;
const room = (id) => `conversation:${id}`;

test("visitor socket: panel_open can't be used to eavesdrop on another visitor's conversation room", async () => {
  const p = await newProperty();
  const a = await victim(p);
  const b = await victim(p);
  const convB = await M.Conversation().findOne({ visitorId: b.doc._id });
  const { s } = await connect(a.token);
  const heard = [];
  s.onAny((ev, d) => heard.push(ev));
  s.emit("visitor:panel_open", { conversationId: String(convB._id) });
  await wait(300);
  serverIo().to(room(convB._id)).emit("message:new", { message: { content: "private agent reply to B" }, conversationId: String(convB._id) });
  await wait(300);
  assert.ok(!heard.includes("message:new"), "visitor A received a message meant for B's conversation");
  s.close();
});

test("visitor socket: visitor:read can't touch other conversations — by id or with an operator object (which would hit every tenant)", async () => {
  const p = await newProperty();
  const other = await newProperty(); // a different tenant entirely
  const a = await victim(p);
  const b = await victim(other);
  const convB = await M.Conversation().findOne({ visitorId: b.doc._id });
  const mk = () => M.Message().create({ conversationId: convB._id, tenantId: other.tenantId, senderId: "x", senderType: "agent", content: "unread", isRead: false });
  await Conversation_setUnread(convB._id, 3);
  const m1 = await mk();
  const { s } = await connect(a.token);
  s.emit("visitor:read", { conversationId: String(convB._id) });
  s.emit("visitor:read", { conversationId: { $ne: null } });
  await wait(500);
  assert.equal((await M.Message().findById(m1._id)).isRead, false, "another tenant's message was marked read");
  assert.equal((await M.Conversation().findById(convB._id)).unreadByVisitor, 3, "another visitor's unread counter was reset");
  s.close();
});
async function Conversation_setUnread(id, n) { await M.Conversation().findByIdAndUpdate(id, { unreadByVisitor: n }); }

test("visitor socket: typing / panel_close can't be spoofed into another visitor's conversation", async () => {
  const p = await newProperty();
  const a = await victim(p);
  const b = await victim(p);
  const convB = await M.Conversation().findOne({ visitorId: b.doc._id });
  const sb = (await connect(b.token)).s;
  const heardB = [];
  sb.onAny((ev) => heardB.push(ev));
  sb.emit("visitor:join", { conversationId: String(convB._id) });
  await wait(200);
  const sa = (await connect(a.token)).s;
  sa.emit("visitor:typing", { conversationId: String(convB._id), isTyping: true });
  sa.emit("visitor:panel_close", { conversationId: String(convB._id) });
  await wait(400);
  assert.ok(!heardB.includes("visitor:typing") && !heardB.includes("visitor:offline"), `B heard spoofed events: ${heardB}`);
  sa.close(); sb.close();
});

test("visitor socket: legitimate flows still work — join/typing/panel_open/read/close on the visitor's OWN conversation", async () => {
  const p = await newProperty();
  const a = await victim(p);
  const own = await M.Conversation().findOne({ visitorId: a.doc._id });
  await M.Message().create({ conversationId: own._id, tenantId: p.tenantId, senderId: "x", senderType: "agent", content: "hello", isRead: false });
  await M.Conversation().findByIdAndUpdate(own._id, { unreadByVisitor: 1 });
  const { s } = await connect(a.token);
  const got = [];
  s.onAny((ev) => got.push(ev));
  s.emit("visitor:join", { conversationId: String(own._id) });
  await wait(200);
  s.emit("visitor:panel_open", { conversationId: String(own._id) });
  s.emit("visitor:read", { conversationId: String(own._id) });
  await wait(400);
  assert.ok(got.includes("visitor:joined"));
  assert.equal((await M.Conversation().findById(own._id)).unreadByVisitor, 0);
  assert.equal((await M.Message().findOne({ conversationId: own._id, senderType: "agent" })).isRead, true);
  // typing from the owner reaches the room (an agent socket would hear it); here: no crash
  s.emit("visitor:typing", { conversationId: String(own._id), isTyping: true });
  s.emit("visitor:close", { conversationId: String(own._id) });
  await wait(300);
  assert.equal((await M.Conversation().findById(own._id)).status, "closed");
  s.close();
});

test("visitor socket: a widgetId for a DIFFERENT property can't be used to post through this visitor", async () => {
  const p = await newProperty();
  const other = await newProperty();
  const a = await victim(p);
  const { s } = await connect(a.token);
  s.emit("visitor:message", { content: "cross-property", widgetId: other.widgetId });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(await M.Message().countDocuments({ content: "cross-property" }), 0);
  s.close();
});

test("visitor socket honours the domain restriction like the REST endpoints", async () => {
  const p = await newProperty({ pro: true, domain: "https://shop.example.test", restrict: true });
  const r = await register({ widgetId: p.widgetId }, { Origin: "https://shop.example.test" });
  const token = r.body.data.visitorToken;
  assert.equal((await connect(token, "https://shop.example.test")).ok, true);
  assert.equal((await connect(token, "https://shop.example.test.evil.test")).ok, false, "lookalike origin must not connect");
});
