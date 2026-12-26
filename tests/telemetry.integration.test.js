/**
 * Central request logging (@bevingh/telemetry ≥ 0.2.1 → a FAKE
 * central-logging-service): what reaches the collector must carry no
 * credentials, no bodies, no emails/phones in URLs — and a collector outage
 * must never affect a request. Run with: npm test
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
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

const TEST_PORT = 58765;
const COLLECTOR_KEY = "sk_test_collector_key";

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-telemetry";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-telemetry";
process.env.JWT_ACCESS_EXPIRES = "15m";
process.env.JWT_REFRESH_EXPIRES = "7d";
process.env.APP_URL = `http://localhost:${TEST_PORT}`;
process.env.APP_NAME = "ChatFlow";
process.env.SUPER_ADMIN_TOKEN = "test-admin-token-0123456789";
process.env.EMAIL_SERVICE_URL = "http://127.0.0.1:1"; // deliberately unreachable — fire-and-forget
process.env.EMAIL_API_KEY = "test";
process.env.TRUST_PROXY = "loopback";
process.env.RATE_LIMIT_AUTH_WINDOW_MS = "60000";
process.env.RATE_LIMIT_AUTH_MAX = "1000";
process.env.RATE_LIMIT_GENERAL_WINDOW_MS = "60000";
process.env.RATE_LIMIT_GENERAL_MAX = "1000";

// Fake collector: records every POST /api/v1/logs batch.
let collectorDown = false;
const batches = [];
const collector = http.createServer((req, res) => {
  let data = "";
  req.on("data", (c) => (data += c));
  req.on("end", () => {
    if (collectorDown) { res.writeHead(503); return res.end(); }
    if (req.method === "POST" && req.url === "/api/v1/logs") {
      batches.push({ key: req.headers["x-api-key"], body: JSON.parse(data || "{}") });
      res.writeHead(201, { "content-type": "application/json" });
      return res.end(JSON.stringify({ success: true }));
    }
    res.writeHead(404);
    res.end();
  });
});

let mongod, app, request, mongoose, telemetry;

test.before(async () => {
  await new Promise((r) => collector.listen(0, "127.0.0.1", r));
  process.env.TELEMETRY_COLLECTOR_URL = `http://127.0.0.1:${collector.address().port}/`;
  process.env.TELEMETRY_API_KEY = COLLECTOR_KEY;
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_telemetry_test");
  ({ app } = require(path.join(__dirname, "..", "server.js")));
  request = require("supertest");
  mongoose = require("mongoose");
  telemetry = require("../src/services/telemetry.service");
  await new Promise((resolve, reject) => {
    if (mongoose.connection.readyState === 1) return resolve();
    mongoose.connection.once("connected", resolve);
    mongoose.connection.once("error", reject);
    setTimeout(() => reject(new Error("Mongo connection timed out")), 15000);
  });
  assert.ok(await telemetry.load(), "telemetry client loaded");
});

test.after(async () => {
  await telemetry.stop();
  await new Promise((r) => collector.close(r));
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
  setImmediate(() => process.exit(0));
});

const shipped = async () => {
  await (await telemetry.load()).client.flush();
  return batches.flatMap((b) => b.body.logs || []);
};
// Match on metadata.url (from originalUrl), independent of `path` — which is
// asserted separately (Router-relative before telemetry 0.2.2).
const entryFor = (logs, p) => logs.filter((l) => String(l.metadata?.url || "").split("?")[0] === p).at(-1);

test("login: logged with status/method, but no password, no issued tokens, no bodies", async () => {
  const email = `own-${Date.now()}@example.test`;
  const reg = await request(app).post("/api/v1/auth/register").send({ name: "Owner", email, password: "hunter2-secret-pw" });
  const access = reg.body.data.accessToken;
  const login = await request(app).post("/api/v1/auth/login").send({ email, password: "hunter2-secret-pw" });
  assert.equal(login.status, 200);
  const profile = await request(app).get("/api/v1/tenant").set("Authorization", `Bearer ${access}`);
  assert.equal(profile.status, 200);

  const logs = await shipped();
  assert.equal(batches.at(-1).key, COLLECTOR_KEY, "collector key sent as X-API-Key");
  const l = entryFor(logs, "/api/v1/auth/login");
  assert.ok(l, "login request was logged");
  assert.equal(l.method, "POST");
  assert.equal(l.statusCode, 200);
  assert.equal(l.service, "chatflow");
  assert.equal(l.path, "/api/v1/auth/login", "full path, not the Router-relative one (telemetry ≥ 0.2.2)");
  assert.equal(l.request.body, undefined, "no request body");
  assert.equal(l.response, undefined, "no response body");
  const t = entryFor(logs, "/api/v1/tenant");
  assert.equal(t.request.headers.authorization, "[REDACTED]");

  const all = JSON.stringify(logs);
  for (const secret of ["hunter2-secret-pw", access, login.body.data.accessToken, login.body.data.refreshToken]) {
    assert.ok(!all.includes(secret), "a credential reached the collector");
  }
});

test("admin lookup: x-admin-token and the email in the query string are redacted", async () => {
  const r = await request(app).get("/api/v1/admin/tenants?email=jane%40example.test").set("x-admin-token", process.env.SUPER_ADMIN_TOKEN);
  assert.equal(r.status, 200);
  const l = entryFor(await shipped(), "/api/v1/admin/tenants");
  assert.equal(l.request.headers["x-admin-token"], "[REDACTED]");
  assert.equal(l.request.query.email, "[REDACTED]");
  assert.match(l.metadata.url, /email=\[REDACTED\]/);
  assert.ok(!JSON.stringify(l).includes("jane"), "email not shipped anywhere");
  assert.ok(!JSON.stringify(l).includes(process.env.SUPER_ADMIN_TOKEN));
});

test("metadata.userId: a signed-in user's entries carry their id (id only); signup's first request too", async () => {
  const email = `uid-${Date.now()}@example.test`;
  const reg = await request(app).post("/api/v1/auth/register").send({ name: "Uid Owner", email, password: "hunter2-secret-pw" });
  assert.equal(reg.status, 201);
  const id = String(reg.body.data.tenant._id || reg.body.data.tenant.id);
  assert.match(id, /^[0-9a-f]{24}$/);
  const access = reg.body.data.accessToken;
  assert.equal((await request(app).get("/api/v1/tenant").set("Authorization", `Bearer ${access}`)).status, 200);
  assert.equal((await request(app).post("/api/v1/auth/login").send({ email, password: "wrong-password" })).status, 401);
  const login = await request(app).post("/api/v1/auth/login").send({ email, password: "hunter2-secret-pw" });
  assert.equal(login.status, 200);

  const logs = (await shipped()).filter((l) => l.metadata?.userId === id);
  const byUrl = (u) => logs.filter((l) => String(l.metadata.url).split("?")[0] === u);
  assert.equal(byUrl("/api/v1/auth/register").length, 1, "the signup request itself carries the new user's id");
  assert.equal(byUrl("/api/v1/tenant").length, 1, "authenticated route carries the id");
  assert.equal(byUrl("/api/v1/auth/login").length, 1, "only the successful login is tagged");
  assert.equal(login.body.data.user.email, email);

  const wrong = (await shipped()).filter((l) => String(l.metadata?.url).endsWith("/auth/login") && l.statusCode === 401).at(-1);
  assert.ok(wrong, "failed login was logged");
  assert.ok(!("userId" in wrong.metadata), "failed login has no userId key");

  // id only: nothing else about the person rides along in metadata, and no PII anywhere
  for (const l of logs) assert.deepEqual(Object.keys(l.metadata).sort(), ["hostname", "protocol", "url", "userId"]);
  const all = JSON.stringify(logs);
  for (const x of [email, "Uid Owner", access, "hunter2-secret-pw"]) assert.ok(!all.includes(x), "PII/credential in a user's log entries");
});

test("metadata.userId: omitted (no key, never empty) when no user is known", async () => {
  assert.equal((await request(app).get("/health")).status, 200);
  assert.equal((await request(app).get("/api/v1/tenant")).status, 401); // no token
  assert.equal((await request(app).get("/api/v1/tenant").set("Authorization", "Bearer not.a.token")).status, 401);
  const logs = (await shipped()).filter((l) => ["/health", "/api/v1/tenant"].includes(String(l.metadata?.url).split("?")[0]));
  assert.ok(logs.length >= 3);
  // Earlier tests' authenticated /api/v1/tenant calls are tagged; the 401s and /health must not be.
  for (const l of logs.filter((x) => x.statusCode !== 200 || x.metadata.url === "/health")) {
    assert.ok(!("userId" in l.metadata), `${l.metadata.url} ${l.statusCode} must omit userId`);
  }
});

test("collector down: requests are unaffected", async () => {
  collectorDown = true;
  try {
    assert.equal((await request(app).get("/health")).status, 200);
    await (await telemetry.load()).client.flush(); // fails internally, never throws
    assert.equal((await request(app).get("/health")).status, 200);
  } finally {
    collectorDown = false;
  }
});

test("unconfigured: the middleware is a pass-through and nothing loads", async () => {
  const saved = process.env.TELEMETRY_API_KEY;
  delete process.env.TELEMETRY_API_KEY;
  try {
    assert.equal(telemetry.isConfigured(), false);
    process.env.TELEMETRY_API_KEY = saved;
    process.env.ENABLE_TELEMETRY = "false";
    assert.equal(telemetry.isConfigured(), false, "ENABLE_TELEMETRY=false switches it off");
  } finally {
    process.env.TELEMETRY_API_KEY = saved;
    delete process.env.ENABLE_TELEMETRY;
  }
});
