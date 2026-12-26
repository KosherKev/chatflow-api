/**
 * Embedding the widget on other sites: the script, its API calls and the
 * Socket.IO long-polling fallback must all work cross-origin from ANY customer
 * domain, while the dashboard-only API stays restricted. Real HTTP requests
 * against a listening server with a foreign Origin header. Run with: npm test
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

const TEST_PORT = 58745;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-embedcors";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-embedcors";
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

const FOREIGN = "https://campus-ministries.vercel.app";
const base = () => `http://[::1]:${serverPort()}`;
let mongod, app, request, mongoose;

test.before(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_embedcors_test");
  ({ app } = require(path.join(__dirname, "..", "server.js")));
  request = require("supertest");
  mongoose = require("mongoose");
  await new Promise((resolve, reject) => {
    if (mongoose.connection.readyState === 1) return resolve();
    mongoose.connection.once("connected", resolve);
    mongoose.connection.once("error", reject);
    setTimeout(() => reject(new Error("Mongo connection timed out")), 15000);
  });
  await new Promise((r) => setTimeout(r, 500));
});
test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
  setImmediate(() => process.exit(0));
});

test("the widget script loads from another origin, in CORS mode (crossorigin=anonymous) and without", async () => {
  for (const headers of [{ Origin: FOREIGN }, {}]) {
    const res = await fetch(`${base()}/widget/chatflow.js`, { headers });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), "*");
    assert.equal(res.headers.get("cross-origin-resource-policy"), "cross-origin");
    assert.match(res.headers.get("content-type"), /javascript/);
    assert.match(res.headers.get("cache-control"), /no-store/, "updates are still picked up immediately");
    assert.equal(res.headers.get("access-control-allow-credentials"), null, "no credentials involved");
  }
});

test("the widget's API calls work from any origin (init + visitor registration)", async () => {
  const reg = await request(app).post("/api/v1/auth/register").send({ name: "Owner", email: `o-${Date.now()}@example.test`, password: "correcthorse1" });
  const prop = await request(app).post("/api/v1/properties").set("Authorization", `Bearer ${reg.body.data.accessToken}`).send({ name: "Campus" });
  const widgetId = prop.body.data.property.widgetId;

  const init = await fetch(`${base()}/api/v1/widget/init/${widgetId}`, { headers: { Origin: FOREIGN } });
  assert.equal(init.status, 200);
  assert.equal(init.headers.get("access-control-allow-origin"), FOREIGN);

  const pre = await fetch(`${base()}/api/v1/widget/visitor`, { method: "OPTIONS", headers: { Origin: FOREIGN, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" } });
  assert.ok(pre.status < 300);
  assert.equal(pre.headers.get("access-control-allow-origin"), FOREIGN);
});

test("Socket.IO long-polling (the WebSocket fallback) is allowed from a customer origin", async () => {
  const res = await fetch(`${base()}/socket.io/?EIO=4&transport=polling`, { headers: { Origin: FOREIGN } });
  assert.equal(res.headers.get("access-control-allow-origin"), FOREIGN);
  assert.equal(res.headers.get("access-control-allow-credentials"), null);
  const pre = await fetch(`${base()}/socket.io/?EIO=4&transport=polling`, { method: "OPTIONS", headers: { Origin: FOREIGN, "Access-Control-Request-Method": "GET" } });
  assert.equal(pre.headers.get("access-control-allow-origin"), FOREIGN);
});

test("...but a socket still needs a valid token, even from an allowed origin", async () => {
  const { io } = require("socket.io-client");
  const sock = io(base(), { transports: ["polling"], reconnection: false, extraHeaders: { Origin: FOREIGN }, auth: {} });
  const err = await new Promise((resolve) => { sock.on("connect", () => resolve(null)); sock.on("connect_error", (e) => resolve(e)); setTimeout(() => resolve("timeout"), 5000); });
  sock.close();
  assert.ok(err && err.message, "connection refused without a token");
  assert.match(err.message, /Authentication token required/);
});

test("the dashboard-only API is still restricted to the allowlist", async () => {
  const res = await fetch(`${base()}/api/v1/properties`, { headers: { Origin: FOREIGN } });
  assert.notEqual(res.headers.get("access-control-allow-origin"), FOREIGN);
  assert.ok(res.status >= 400, `restricted route refused a foreign origin (status ${res.status})`);
  const ok = await fetch(`${base()}/api/v1/properties`, { headers: { Origin: "http://allowed.example.test" } });
  assert.equal(ok.headers.get("access-control-allow-origin"), "http://allowed.example.test");
});
