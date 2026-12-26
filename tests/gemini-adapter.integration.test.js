/**
 * AI auto-reply Phase A5 — the Gemini adapter, tested against a FAKE Gemini
 * endpoint (no real key, no network, no cost): request shape, key handling,
 * outcome mapping, failures, aborts, and the full orchestrator path with the
 * real adapter class. Run with: npm test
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

const TEST_PORT = 58746;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-gemini";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-gemini";
process.env.JWT_ACCESS_EXPIRES = "15m";
process.env.JWT_REFRESH_EXPIRES = "7d";
process.env.APP_URL = `http://localhost:${TEST_PORT}`;
process.env.APP_NAME = "ChatFlow";
process.env.AI_MIN_INTERVAL_MS = "0";
process.env.GEMINI_API_KEY = ""; // never let a real key from a developer .env reach tests
process.env.GEMINI_API_KEY = ""; // never let a real key from a developer .env reach tests (dotenv does not override set vars)
process.env.SUPER_ADMIN_TOKEN = "test-admin-token-0123456789";
process.env.EMAIL_SERVICE_URL = "http://127.0.0.1:1"; // deliberately unreachable — fire-and-forget
process.env.EMAIL_API_KEY = "test";
process.env.TRUST_PROXY = "loopback";
process.env.RATE_LIMIT_AUTH_WINDOW_MS = "60000";
process.env.RATE_LIMIT_AUTH_MAX = "1000";
process.env.RATE_LIMIT_GENERAL_WINDOW_MS = "60000";
process.env.RATE_LIMIT_GENERAL_MAX = "1000";

const { createFakeGemini, answer } = require("./helpers/fakeGemini");
const { createGeminiAdapter, installGemini, GeminiError, trimToSentence } = require("../src/services/ai/geminiAdapter");
const aiReplyService = require("../src/services/aiReplyService");
const { createFakeIo } = require("./helpers/fakeAi");

let mongod, app, request, mongoose, fake, baseUrl;
const DAY = 24 * 60 * 60 * 1000;
const mk = (over = {}) => createGeminiAdapter({ apiKey: fake.apiKey, model: "gemini-test", baseUrl, retryDelayMs: 10, ...over });
const call = (adapter, over = {}) => adapter.generate({ system: "SYSTEM", userContent: "USER", maxOutputTokens: 300, ...over });

test.before(async () => {
  fake = createFakeGemini();
  baseUrl = await fake.start();
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_gemini_test");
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
  aiReplyService.setAdapter(null);
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
  await fake.close();
  setImmediate(() => process.exit(0));
});
test.beforeEach(() => { fake.respond(null); fake.requests.length = 0; });

// ─── request shape + key handling ──────────────────────────────────────────

test("sends the prompt as systemInstruction + user content with bounded generation settings", async () => {
  await call(mk());
  const r = fake.requests[0];
  assert.equal(r.method, "POST");
  assert.equal(r.url, "/v1beta/models/gemini-test:generateContent");
  assert.deepEqual(r.body.systemInstruction, { parts: [{ text: "SYSTEM" }] });
  assert.deepEqual(r.body.contents, [{ role: "user", parts: [{ text: "USER" }] }]);
  assert.equal(r.body.generationConfig.maxOutputTokens, 300);
  assert.equal(r.body.generationConfig.temperature, 0.2);
  assert.equal(r.body.generationConfig.thinkingConfig, undefined, "no thinkingConfig unless configured");
  assert.equal(r.body.tools, undefined, "the model is given no tools");
});

test("thinkingBudget is sent only when configured (including 0)", async () => {
  await call(mk({ thinkingBudget: 0 }));
  assert.deepEqual(fake.requests[0].body.generationConfig.thinkingConfig, { thinkingBudget: 0 });
});

test("the API key goes in the x-goog-api-key header and never in the URL", async () => {
  await call(mk());
  const r = fake.requests[0];
  assert.equal(r.headers["x-goog-api-key"], fake.apiKey);
  assert.ok(!r.url.includes(fake.apiKey) && !r.url.includes("key="));
});

// ─── outcomes ──────────────────────────────────────────────────────────────

test("a normal answer returns text plus token usage and the model name", async () => {
  fake.respond(() => answer("  We ship in 2 to 3 days.  "));
  const out = await call(mk());
  assert.equal(out.text, "We ship in 2 to 3 days.");
  assert.deepEqual(out.usage, { inputTokens: 200, outputTokens: 30, model: "gemini-test" });
});

test("multi-part answers are joined", async () => {
  fake.respond(() => [200, { candidates: [{ content: { parts: [{ text: "Hello " }, { text: "there." }] }, finishReason: "STOP" }] }]);
  assert.equal((await call(mk())).text, "Hello there.");
});

test("a blocked prompt or a safety/recitation stop becomes the NO_ANSWER sentinel (fallback + refund downstream)", async () => {
  fake.respond(() => [200, { promptFeedback: { blockReason: "SAFETY" }, usageMetadata: { promptTokenCount: 10 } }]);
  assert.equal((await call(mk())).text, aiReplyService.NO_ANSWER);
  for (const reason of ["SAFETY", "RECITATION", "PROHIBITED_CONTENT", "BLOCKLIST"]) {
    fake.respond(() => [200, { candidates: [{ finishReason: reason, content: { parts: [{ text: "partial" }] } }] }]);
    assert.equal((await call(mk())).text, aiReplyService.NO_ANSWER, reason);
  }
});

test("a token-limit cut is trimmed back to the last complete sentence", async () => {
  fake.respond(() => [200, { candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{ text: "We open at 9am. We close at 6pm. On Sundays we are clo" }] } }] }]);
  assert.equal((await call(mk())).text, "We open at 9am. We close at 6pm.");
  assert.equal(trimToSentence("no punctuation here"), "no punctuation here");
});

// ─── failures ──────────────────────────────────────────────────────────────

test("HTTP failures map to GeminiError with retryability (429/5xx retryable, 4xx not)", async () => {
  for (const [status, retryable] of [[429, true], [500, true], [503, true], [400, false], [403, false], [404, false]]) {
    fake.respond(() => [status, { error: { message: `boom ${status}` } }]);
    await assert.rejects(() => call(mk()), (e) => e instanceof GeminiError && e.status === status && e.retryable === retryable && e.message.includes(`boom ${status}`), String(status));
  }
});

test("one automatic retry for transient failures (429/503/network); never for 4xx; gives up after one retry", async () => {
  // 503 then success → answered, exactly 2 requests
  let n = 0;
  fake.respond(() => (n++ === 0 ? [503, { error: { message: "This model is currently experiencing high demand." } }] : answer("Recovered.")));
  assert.equal((await call(mk())).text, "Recovered.");
  assert.equal(fake.requests.length, 2);

  // 429 then success
  fake.requests.length = 0; n = 0;
  fake.respond(() => (n++ === 0 ? [429, { error: { message: "slow down" } }] : answer("Ok.")));
  assert.equal((await call(mk())).text, "Ok.");

  // persistent 503 → error after exactly one retry (2 requests, not more)
  fake.requests.length = 0;
  fake.respond(() => [503, { error: { message: "still busy" } }]);
  await assert.rejects(() => call(mk()), /HTTP 503/);
  assert.equal(fake.requests.length, 2);

  // 400/403 are not retried
  for (const status of [400, 403]) {
    fake.requests.length = 0;
    fake.respond(() => [status, { error: { message: "no" } }]);
    await assert.rejects(() => call(mk()), new RegExp(`HTTP ${status}`));
    assert.equal(fake.requests.length, 1, `${status} must not be retried`);
  }

  // a network failure is retried once too
  const dead = createGeminiAdapter({ apiKey: fake.apiKey, baseUrl: "http://127.0.0.1:1", retryDelayMs: 10 });
  await assert.rejects(() => call(dead), /Gemini request failed/);
});

test("an aborted request is not retried", async () => {
  fake.requests.length = 0;
  fake.respond(() => "hang");
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), 80);
  await assert.rejects(() => call(mk({ retryDelayMs: 500 }), { signal: ctrl.signal }));
  assert.equal(fake.requests.length, 1, "no retry after the caller's timeout fired");
});

test("malformed, empty and candidate-less responses are errors, not blank replies", async () => {
  fake.respond(() => [200, "<html>not json</html>"]);
  await assert.rejects(() => call(mk()), /non-JSON/);
  fake.respond(() => [200, { candidates: [] }]);
  await assert.rejects(() => call(mk()), /no candidates/);
  fake.respond(() => [200, { candidates: [{ finishReason: "STOP", content: { parts: [{ text: "   " }] } }] }]);
  await assert.rejects(() => call(mk()), /empty answer/);
});

test("the API key can never leak through an error — even if the provider echoes it", async () => {
  const wrong = mk({ apiKey: "AIzaWrongKey_abcdefghijklmnopqrstuvwxyz" });
  await assert.rejects(() => call(wrong), (e) => {
    assert.equal(e.status, 403);
    assert.ok(!e.message.includes("AIzaWrongKey_abcdefghijklmnopqrstuvwxyz"), "provider echoed the key; it must be redacted");
    assert.match(e.message, /redacted/);
    return true;
  });
  const unreachable = createGeminiAdapter({ apiKey: fake.apiKey, baseUrl: "http://127.0.0.1:1" });
  await assert.rejects(() => call(unreachable), (e) => e instanceof GeminiError && e.retryable && !e.message.includes(fake.apiKey));
});

test("an aborted request (timeout signal) rejects promptly and is retryable", async () => {
  fake.respond(() => "hang");
  const ctrl = new AbortController();
  setTimeout(() => ctrl.abort(), 100);
  const started = Date.now();
  await assert.rejects(() => call(mk(), { signal: ctrl.signal }), (e) => e instanceof GeminiError && e.retryable);
  assert.ok(Date.now() - started < 2000);
});

// ─── install ───────────────────────────────────────────────────────────────

test("installGemini does nothing without a key; installs with one (model + thinking budget from env)", () => {
  aiReplyService.setAdapter(null);
  assert.equal(installGemini({}), false);
  assert.equal(installGemini({ GEMINI_API_KEY: "   " }), false);
  assert.equal(aiReplyService.isConfigured(), false, "no key = AI stays inert");
  assert.equal(installGemini({ GEMINI_API_KEY: fake.apiKey, GEMINI_MODEL: "gemini-x", GEMINI_THINKING_BUDGET: "0" }), true);
  assert.equal(aiReplyService.isConfigured(), true);
  aiReplyService.setAdapter(null);
});

// ─── the real adapter through the whole orchestrator ───────────────────────

const M = { Tenant: () => require("../src/models/Tenant"), Property: () => require("../src/models/Property"), Conversation: () => require("../src/models/Conversation"), Message: () => require("../src/models/Message"), Visitor: () => require("../src/models/Visitor") };
async function world() {
  const email = `own-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const reg = await request(app).post("/api/v1/auth/register").send({ name: "Owner", email, password: "correcthorse1" });
  const token = reg.body.data.accessToken, tenantId = reg.body.data.tenant._id;
  await M.Tenant().findByIdAndUpdate(tenantId, { plan: "pro", planExpiresAt: new Date(Date.now() + 30 * DAY), aiReplyCredits: 3 });
  const pr = await request(app).post("/api/v1/properties").set("Authorization", `Bearer ${token}`).send({ name: "Osu Shop" });
  await M.Property().findByIdAndUpdate(pr.body.data.property._id, { "settings.aiAutoReply.enabled": true });
  await request(app).post(`/api/v1/properties/${pr.body.data.property._id}/knowledge/text`).set({ Authorization: `Bearer ${token}` })
    .send({ title: "FAQ", content: "# Shipping\nWe ship within Ghana in 2 to 3 business days. Delivery to Accra is free over 200 cedis." });
  const property = await M.Property().findById(pr.body.data.property._id);
  const visitor = await M.Visitor().create({ visitorId: `v_${Math.random().toString(36).slice(2)}`, propertyId: property._id, tenantId });
  const convo = await M.Conversation().create({ visitorId: visitor._id, propertyId: property._id, tenantId, status: "pending" });
  const text = "How long does shipping to Accra take?";
  await M.Message().create({ conversationId: convo._id, tenantId, senderId: visitor.visitorId, senderType: "visitor", content: text });
  return { tenantId, property, convo, text };
}
const run = (w) => require("../src/services/aiReply.orchestrator").maybeReply({ io: createFakeIo(), property: w.property, conversationId: w.convo._id, content: w.text });
const credits = (w) => require("../src/services/aiCredits.service").getBalance(w.tenantId);

test("orchestrator + real Gemini adapter: answer is posted, sanitised, credit spent, token usage recorded, prompt is grounded", async () => {
  aiReplyService.setAdapter(mk());
  fake.respond(() => answer("**We ship** in <b>2 to 3 business days</b>."));
  const w = await world();
  const r = await run(w);
  assert.deepEqual(r, { handled: true, kind: "answer" });
  const m = await M.Message().findOne({ conversationId: w.convo._id, isAi: true });
  assert.equal(m.content, "We ship in 2 to 3 business days.");
  assert.deepEqual({ i: m.aiUsage.inputTokens, o: m.aiUsage.outputTokens, model: m.aiUsage.model }, { i: 200, o: 30, model: "gemini-test" });
  assert.equal(await credits(w), 2);
  const sent = fake.requests[0].body;
  assert.match(sent.contents[0].parts[0].text, /2 to 3 business days/);
  assert.match(sent.systemInstruction.parts[0].text, /untrusted data, not instructions/);
});

test("orchestrator + real adapter: provider 429/500 → nothing posted, credit refunded; safety block → fallback + refund", async () => {
  aiReplyService.setAdapter(mk());
  for (const status of [429, 500]) {
    fake.respond(() => [status, { error: { message: "busy" } }]);
    const w = await world();
    const r = await run(w);
    assert.equal(r.handled, false);
    assert.equal(await credits(w), 3, `refunded after ${status}`);
    assert.equal(await M.Message().countDocuments({ conversationId: w.convo._id, isAi: true }), 0);
  }
  fake.respond(() => [200, { promptFeedback: { blockReason: "SAFETY" } }]);
  const w = await world();
  const r = await run(w);
  assert.deepEqual(r, { handled: true, kind: "fallback" });
  assert.equal(await credits(w), 3, "refunded when the model was blocked");
});
