/**
 * One-time tokens (password reset, agent invite) with DISTINCT access/refresh
 * secrets — the production setup. Regression for the reset flow that failed
 * whenever the secrets differed (reset tokens are signed with the access
 * secret, but were verified against the refresh secret first, which throws).
 * Also: a one-time token is never a session, and purposes don't cross.
 * Run with: npm test
 */
const test = require("node:test");
const { serverPort } = require("./helpers/serverPort");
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
process.env.JWT_ACCESS_SECRET = "test-access-secret-onetime-AAAA";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-onetime-BBBB"; // deliberately different
process.env.JWT_ACCESS_EXPIRES = "15m";
process.env.JWT_REFRESH_EXPIRES = "7d";
process.env.APP_URL = `http://localhost:${TEST_PORT}`;
process.env.APP_NAME = "ChatFlow";
process.env.EMAIL_SERVICE_URL = "http://127.0.0.1:1"; // deliberately unreachable — fire-and-forget
process.env.EMAIL_API_KEY = "test";
process.env.TRUST_PROXY = "loopback";
process.env.RATE_LIMIT_AUTH_WINDOW_MS = "60000";
process.env.RATE_LIMIT_AUTH_MAX = "1000";
process.env.RATE_LIMIT_GENERAL_WINDOW_MS = "60000";
process.env.RATE_LIMIT_GENERAL_MAX = "1000";

let mongod, app, request, mongoose, Client;

test.before(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_onetime_test");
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
  await new Promise((r) => setTimeout(r, 300));
});

test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
  setImmediate(() => process.exit(0));
});

const Tenant = () => require("../src/models/Tenant");
const Agent = () => require("../src/models/Agent");
const jwtUtil = () => require("../src/utils/jwt");

const register = async () => {
  const email = `own-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const r = await request(app).post("/api/v1/auth/register").send({ name: "Owner", email, password: "correcthorse1" });
  return { email, tenantId: r.body.data.tenant._id, accessToken: r.body.data.accessToken };
};
const storedResetToken = async (Model, email) =>
  (await Model.findOne({ email }).select("+passwordResetToken")).passwordResetToken;
const login = (email, password) => request(app).post("/api/v1/auth/login").send({ email, password });
const reset = (token, password) => request(app).post("/api/v1/auth/reset-password").send({ token, password });

test("tenant: forgot → reset works with distinct secrets; token is single-use; old sessions die", async () => {
  const o = await register();
  assert.equal((await request(app).post("/api/v1/auth/forgot-password").send({ email: o.email })).status, 200);
  const token = await storedResetToken(Tenant(), o.email);

  const r = await reset(token, "brandNewPass9");
  assert.equal(r.status, 200, `reset should succeed, got ${r.status} ${JSON.stringify(r.body)}`);
  assert.equal((await login(o.email, "brandNewPass9")).status, 200, "new password works");
  assert.notEqual((await login(o.email, "correcthorse1")).status, 200, "old password no longer works");
  assert.equal((await reset(token, "anotherPass9")).status, 400, "token cannot be reused");
  assert.equal((await request(app).get("/api/v1/tenant").set({ Authorization: `Bearer ${o.accessToken}` })).status, 401, "pre-reset session revoked");
});

test("agent: forgot → reset works", async () => {
  const o = await register();
  const agent = await Agent().create({ tenantId: o.tenantId, name: "Ama", email: `ama-${Date.now()}@example.test`, role: "agent", status: "active", password: "correcthorse1" });
  await request(app).post("/api/v1/auth/forgot-password").send({ email: agent.email });
  const r = await reset(await storedResetToken(Agent(), agent.email), "agentNewPass9");
  assert.equal(r.status, 200);
  assert.equal((await login(agent.email, "agentNewPass9")).status, 200);
});

test("a reset link issued before the fix (no purpose claim) still works within its hour", async () => {
  const o = await register();
  const jwt = require("jsonwebtoken");
  const legacy = jwt.sign({ id: o.tenantId, type: "tenant" }, process.env.JWT_ACCESS_SECRET, { expiresIn: "1h" });
  await Tenant().findByIdAndUpdate(o.tenantId, { passwordResetToken: legacy, passwordResetExpires: new Date(Date.now() + 3600e3) });
  assert.equal((await reset(legacy, "legacyPass99")).status, 200);
});

test("a reset token is never a session: rejected by REST and by the socket", async () => {
  const o = await register();
  await request(app).post("/api/v1/auth/forgot-password").send({ email: o.email });
  const token = await storedResetToken(Tenant(), o.email);

  assert.equal((await request(app).get("/api/v1/tenant").set({ Authorization: `Bearer ${token}` })).status, 401);

  const err = await new Promise((resolve) => {
    const s = Client(`http://[::1]:${serverPort()}`, { auth: { token }, transports: ["websocket"], reconnection: false });
    s.on("connect", () => { s.close(); resolve(null); });
    s.on("connect_error", (e) => { s.close(); resolve(e); });
  });
  assert.ok(err, "socket handshake must be refused");
});

test("purposes don't cross: invite ≠ reset, access/refresh ≠ reset", async () => {
  const o = await register();
  const invite = jwtUtil().generateOnetimeToken({ tenantId: o.tenantId, email: "x@example.test", type: "agent_invite" }, "agent_invite", "24h");
  // Plant the invite token as if it were the stored reset token: the purpose check alone must stop it.
  await Tenant().findByIdAndUpdate(o.tenantId, { passwordResetToken: invite, passwordResetExpires: new Date(Date.now() + 3600e3) });
  assert.equal((await reset(invite, "shouldNotWork1")).status, 400);

  await request(app).post("/api/v1/auth/forgot-password").send({ email: o.email });
  const resetToken = await storedResetToken(Tenant(), o.email);
  const acc = await request(app).post("/api/v1/agents/accept-invite").send({ token: resetToken, password: "shouldNotWork1" });
  assert.equal(acc.status, 400, "a reset token can't accept an invite");

  const refresh = jwtUtil().generateRefreshToken({ id: o.tenantId, tokenVersion: 0, type: "tenant" });
  assert.equal((await reset(refresh, "shouldNotWork1")).status, 400);
  assert.equal((await reset(o.accessToken, "shouldNotWork1")).status, 400);
});

test("verifyOnetimeToken: wrong purpose and wrong secret both throw", () => {
  const { generateOnetimeToken, verifyOnetimeToken, generateRefreshToken } = jwtUtil();
  const t = generateOnetimeToken({ id: "x", type: "tenant" }, "password_reset");
  assert.equal(verifyOnetimeToken(t, "password_reset").purpose, "password_reset");
  assert.throws(() => verifyOnetimeToken(t, "agent_invite"));
  assert.throws(() => verifyOnetimeToken(generateRefreshToken({ id: "x", type: "tenant" }), "password_reset"));
  assert.throws(() => generateOnetimeToken({ id: "x" }), /purpose/);
});
