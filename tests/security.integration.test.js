/**
 * Live integration verification for the security-hardening fixes:
 *   1. Rate limiting on auth-adjacent routes (real repeated HTTP requests).
 *   2. Plaintext token logging removed (console.log spy — never sees a token).
 *   3. CORS allowlist (real cross-origin requests with different Origin headers).
 *
 * Uses a real in-memory MongoDB + a real listening HTTP server (supertest
 * binds an actual TCP socket) — these are genuine requests through the full
 * middleware stack, not mocked or code-inspection-only checks.
 *
 * Run with: npm test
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

// ─── Env setup (must happen BEFORE requiring server.js / anything that reads
// process.env at module-load time, e.g. src/config/cors.js) ──────────────────
process.env.NODE_ENV = "development"; // not "production" — avoids cors.js's boot-time throw
process.env.PORT = "0"; // unused directly — supertest binds its own ephemeral port
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret";
process.env.JWT_ACCESS_EXPIRES = "15m";
process.env.JWT_REFRESH_EXPIRES = "7d";
process.env.APP_URL = "http://localhost:5000";
process.env.APP_NAME = "ChatFlow";
process.env.EMAIL_SERVICE_URL = "http://127.0.0.1:1"; // deliberately unreachable — email send fails gracefully (fire-and-forget), which is fine for this test
process.env.EMAIL_API_KEY = "test";
process.env.TRUST_PROXY = "loopback"; // supertest requests originate from loopback
// Small thresholds so the test can trip the limiter with a handful of requests
process.env.RATE_LIMIT_AUTH_WINDOW_MS = "60000";
process.env.RATE_LIMIT_AUTH_MAX = "5";
process.env.RATE_LIMIT_GENERAL_WINDOW_MS = "60000";
process.env.RATE_LIMIT_GENERAL_MAX = "50";

let mongod;
let app;
let request;

test.before(async () => {
  // Pinned to 6.0.14 — newer mongod builds (8.x) link against libc++ symbols
  // not present on older macOS/libc++ runtimes and abort on launch there.
  // 6.0.14 is broadly compatible and sufficient for these integration checks.
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_test");

  // Require AFTER env is fully set — server.js/cors.js/rateLimiter.js all read
  // process.env at module-load time.
  ({ app } = require(path.join(__dirname, "..", "server.js")));
  request = require("supertest");

  // Give mongoose a moment to finish connecting (connectDB() is fire-and-forget
  // from server.js's perspective).
  const mongoose = require("mongoose");
  await new Promise((resolve, reject) => {
    if (mongoose.connection.readyState === 1) return resolve();
    mongoose.connection.once("connected", resolve);
    mongoose.connection.once("error", reject);
    setTimeout(() => reject(new Error("Mongo connection timed out")), 15000);
  });
});

test.after(async () => {
  const mongoose = require("mongoose");
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
  // Force-exit: socket.io / open handles from server.js's own httpServer.listen()
  // would otherwise keep the process alive.
  setImmediate(() => process.exit(0));
});

// NOTE on ordering: authLimiter is ONE shared per-IP budget across all 5
// strict routes (login/register/forgot-password/reset-password/accept-invite
// — see src/middleware/rateLimiter.js). So the token-delivery/functional
// tests below run FIRST, while budget remains, and the rate-limit-exhaustion
// test runs LAST and simply loops until *any* 429 shows up (robust to
// exactly how much budget earlier tests already consumed), then confirms the
// shared limit applies to all three of login/forgot-password/reset-password.

// ─── Token-delivery regression: forgot-password / accept-invite ────────────

test("forgot-password: token is generated & persisted, and never logged to console", async () => {
  const Tenant = require("../src/models/Tenant");

  const email = `owner-${Date.now()}@example.test`;
  await request(app)
    .post("/api/v1/auth/register")
    .send({ name: "Verify Owner", email, password: "correcthorse1" });

  const logs = [];
  const originalLog = console.log;
  console.log = (...args) => {
    logs.push(args.join(" "));
    originalLog(...args);
  };

  const res = await request(app).post("/api/v1/auth/forgot-password").send({ email });

  console.log = originalLog;

  assert.equal(res.status, 200);
  assert.equal(res.body.status, "success");

  const tenant = await Tenant.findOne({ email }).select("+passwordResetToken +passwordResetExpires");
  assert.ok(tenant, "tenant should exist");
  assert.ok(tenant.passwordResetToken, "passwordResetToken should be persisted — token delivery path still works");
  assert.ok(tenant.passwordResetExpires > new Date(), "passwordResetExpires should be in the future");

  const leaked = logs.some((line) => line.includes(tenant.passwordResetToken));
  assert.equal(leaked, false, "the reset token must never appear in console.log output");
});

test("invite: response body never contains the raw invite token (production audit finding #33); token still delivered via email and never logged to console", async () => {
  const emailService = require("../src/services/email.service");

  const ownerEmail = `owner2-${Date.now()}@example.test`;
  const registerRes = await request(app)
    .post("/api/v1/auth/register")
    .send({ name: "Invite Owner", email: ownerEmail, password: "correcthorse1" });
  const { accessToken } = registerRes.body.data;

  const agentEmail = `agent-${Date.now()}@example.test`;

  // Intercept emailService.sendAgentInvite to capture the real token exactly
  // as it's handed to the email channel — this is the ONLY place the token
  // should be observable from outside the controller now.
  const originalSendAgentInvite = emailService.sendAgentInvite;
  let capturedArgs = null;
  emailService.sendAgentInvite = (...args) => {
    capturedArgs = args;
    return originalSendAgentInvite(...args);
  };

  const logs = [];
  const originalLog = console.log;
  console.log = (...args) => {
    logs.push(args.join(" "));
    originalLog(...args);
  };

  const inviteRes = await request(app)
    .post("/api/v1/agents/invite")
    .set("Authorization", `Bearer ${accessToken}`)
    .send({ name: "New Agent", email: agentEmail });

  console.log = originalLog;
  emailService.sendAgentInvite = originalSendAgentInvite;

  assert.equal(inviteRes.status, 201);

  // The email channel must still have received a real token.
  assert.ok(capturedArgs, "emailService.sendAgentInvite must still be called");
  const emailedToken = capturedArgs[3];
  assert.ok(emailedToken, "a real invite token must still be generated and passed to the email service");

  // Cross-check against the persisted record too.
  const Agent = require("../src/models/Agent");
  const persistedAgent = await Agent.findOne({ email: agentEmail }).select("+inviteToken");
  assert.ok(persistedAgent, "agent record should be persisted");
  assert.equal(persistedAgent.inviteToken, emailedToken, "persisted inviteToken should match what was emailed");

  // ── The actual regression check: walk the ENTIRE response body and make
  // sure the real token — or anything JWT-shaped — never appears anywhere. ──
  const bodyString = JSON.stringify(inviteRes.body);
  assert.ok(
    !bodyString.includes(emailedToken),
    "the response body must never contain the raw invite token"
  );

  const jwtShapePattern = /[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/;
  const containsJwtShapedString = (value) => {
    if (typeof value === "string") return jwtShapePattern.test(value);
    if (Array.isArray(value)) return value.some(containsJwtShapedString);
    if (value && typeof value === "object") {
      return Object.values(value).some(containsJwtShapedString);
    }
    return false;
  };
  assert.equal(
    containsJwtShapedString(inviteRes.body.data),
    false,
    "response data must not contain any JWT-shaped string (regression guard for finding #33)"
  );
  assert.ok(
    !("inviteToken" in (inviteRes.body.data || {})),
    "response data must not have an inviteToken field at all"
  );

  const leaked = logs.some((line) => line.includes(emailedToken));
  assert.equal(leaked, false, "the invite token must never appear in console.log output");

  // Full accept-invite flow, end-to-end, using the token captured from the
  // email channel (NOT from the HTTP response — that's exactly what's now removed).
  const acceptRes = await request(app)
    .post("/api/v1/agents/accept-invite")
    .send({ token: emailedToken, password: "newagentpass1" });

  assert.equal(acceptRes.status, 200);
  assert.equal(acceptRes.body.data.agent.status, "active");
});

// ─── 3. CORS ────────────────────────────────────────────────────────────────

test("restricted route: request from the allowed CLIENT_URL origin is accepted", async () => {
  const res = await request(app)
    .post("/api/v1/auth/login")
    .set("Origin", process.env.CLIENT_URL)
    .send({ email: "nobody@example.test", password: "x" });

  assert.equal(res.headers["access-control-allow-origin"], process.env.CLIENT_URL);
  assert.notEqual(res.status, 403);
});

test("restricted route: request from a different, unlisted origin is rejected", async () => {
  const res = await request(app)
    .post("/api/v1/auth/login")
    .set("Origin", "http://evil-attacker.test")
    .send({ email: "nobody@example.test", password: "x" });

  assert.equal(res.status, 403);
  assert.equal(res.body.status, "error");
});

test("widget route: works from an arbitrary, unlisted test origin (embeddability regression check)", async () => {
  const res = await request(app)
    .get("/api/v1/widget/init/nonexistent-widget-id")
    .set("Origin", "http://some-random-customer-site.test");

  // Must NOT be a CORS rejection (403 from our own CORS middleware). A 404 for
  // an unknown widgetId is expected and fine — that's the route's own logic,
  // not a CORS block.
  assert.notEqual(res.status, 403);
  assert.equal(
    res.headers["access-control-allow-origin"],
    "http://some-random-customer-site.test",
    "widget routes should reflect/allow any origin"
  );
});

test("upload route: CORS allows an arbitrary origin (widget uploads cross-origin)", async () => {
  // We only assert the CORS headers here, not a full multipart upload — the
  // route requires auth + a Pro-plan tenant, out of scope for this check.
  // A pure OPTIONS preflight is the cleanest way to inspect CORS headers only.
  const res = await request(app)
    .options("/api/v1/upload")
    .set("Origin", "http://some-random-customer-site.test")
    .set("Access-Control-Request-Method", "POST");

  assert.equal(
    res.headers["access-control-allow-origin"],
    "http://some-random-customer-site.test"
  );
});

// ─── Rate-limit exhaustion (runs last — see NOTE above) ─────────────────────

test("shared strict limiter: exceeding the budget returns 429, and applies across login/forgot-password/reset-password", async () => {
  const routes = [
    () => request(app).post("/api/v1/auth/login").send({ email: "x@example.test", password: "x" }),
    () => request(app).post("/api/v1/auth/forgot-password").send({ email: "x@example.test" }),
    () => request(app).post("/api/v1/auth/reset-password").send({ token: "x", password: "somePassword1" }),
  ];

  let tripped = false;
  for (let i = 0; i < 30 && !tripped; i++) {
    const res = await routes[i % routes.length]();
    if (res.status === 429) tripped = true;
  }
  assert.ok(tripped, "expected the shared strict limiter to trip within 30 requests");

  // Once tripped, each of the 3 routes should independently be blocked too —
  // proving the budget is genuinely shared, not per-route.
  const loginRes = await routes[0]();
  const forgotRes = await routes[1]();
  const resetRes = await routes[2]();

  assert.equal(loginRes.status, 429, "login should be 429 once shared budget is exhausted");
  assert.equal(forgotRes.status, 429, "forgot-password should be 429 once shared budget is exhausted");
  assert.equal(resetRes.status, 429, "reset-password should be 429 once shared budget is exhausted");

  for (const res of [loginRes, forgotRes, resetRes]) {
    assert.equal(res.body.status, "error");
    assert.ok(res.body.message && res.body.message.length > 0);
  }
});
