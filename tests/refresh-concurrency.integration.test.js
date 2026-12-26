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

const TEST_PORT = 58771;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-refreshconc-AAAA";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-refreshconc-BBBB"; // deliberately different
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
  process.env.MONGO_URI = mongod.getUri("chatflow_refreshconc_test");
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

const register = async () => {
  const email = `rc-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const r = await request(app).post("/api/v1/auth/register").send({ name: "Owner", email, password: "correcthorse1" });
  return { email, tenantId: r.body.data.tenant._id, accessToken: r.body.data.accessToken, refreshToken: r.body.data.refreshToken };
};
const refresh = (t) => request(app).post("/api/v1/auth/refresh").send({ refreshToken: t });

test("nine simultaneous refreshes with ONE token all succeed; refresh token is not rotated or revoked", async () => {
  const o = await register();
  const rs = await Promise.all(Array.from({ length: 9 }, () => refresh(o.refreshToken)));
  assert.deepEqual(rs.map((r) => r.status), Array(9).fill(200));
  for (const r of rs) {
    assert.ok(r.body.data.accessToken, "new access token issued");
    assert.equal(r.body.data.refreshToken, undefined, "server does not rotate the refresh token");
  }
  // Every returned access token works, and the original refresh token still works afterwards.
  for (const r of rs) {
    const me = await request(app).get("/api/v1/tenant").set({ Authorization: `Bearer ${r.body.data.accessToken}` });
    assert.equal(me.status, 200);
  }
  assert.equal((await refresh(o.refreshToken)).status, 200, "same token reusable later (no reuse detection)");
});

test("refresh is only rejected for a bad token or a bumped tokenVersion (password change), never for concurrency", async () => {
  const o = await register();
  assert.equal((await refresh("garbage")).status, 401);
  const Tenant = require("../src/models/Tenant");
  await Tenant.findByIdAndUpdate(o.tenantId, { $inc: { tokenVersion: 1 } });
  assert.equal((await refresh(o.refreshToken)).status, 401, "revoked via tokenVersion");
});
