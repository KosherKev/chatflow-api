/**
 * Widget appearance customization (audit F-19, Pro): logoUrl / fontFamily /
 * bubbleIcon, plus honouring showBranding=false on Pro.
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

const TEST_PORT = 58737;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-appearance";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-appearance";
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

let mongod, app, request, mongoose;

test.before(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_appearance_test");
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

async function setup({ pro }) {
  const Tenant = require("../src/models/Tenant");
  const email = `own-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const reg = await request(app).post("/api/v1/auth/register").send({ name: "Owner", email, password: "correcthorse1" });
  const token = reg.body.data.accessToken;
  const tenantId = reg.body.data.tenant._id;
  if (pro) await Tenant.findByIdAndUpdate(tenantId, { plan: "pro" });
  const r = await request(app).post("/api/v1/properties").set("Authorization", `Bearer ${token}`).send({ name: "Site" });
  return { token, tenantId, property: r.body.data.property };
}

const put = (token, id, settings) =>
  request(app).put(`/api/v1/properties/${id}`).set("Authorization", `Bearer ${token}`).send({ settings });
const init = (widgetId) => request(app).get(`/api/v1/widget/init/${widgetId}`);

test("F-19: Free plan is refused (403, with a reason) when setting appearance options", async () => {
  const { token, property } = await setup({ pro: false });
  const res = await put(token, property._id, { fontFamily: "serif", bubbleIcon: "help" });
  assert.equal(res.status, 403);
  assert.match(res.body.message, /requires a Pro plan/);
  assert.match(res.body.message, /fontFamily, bubbleIcon/);
});

test("F-19: Free plan can still change basic settings and reset appearance to defaults", async () => {
  const { token, property } = await setup({ pro: false });
  const res = await put(token, property._id, { color: "#112233", fontFamily: "system", bubbleIcon: "chat", logoUrl: "" });
  assert.equal(res.status, 200);
});

test("F-19: Pro can set logo/font/icon and the public widget config exposes them", async () => {
  const { token, property } = await setup({ pro: true });
  const res = await put(token, property._id, { logoUrl: "https://cdn.example.test/logo.png", fontFamily: "rounded", bubbleIcon: "sparkle" });
  assert.equal(res.status, 200);

  const cfg = await init(property.widgetId);
  assert.equal(cfg.body.data.settings.logoUrl, "https://cdn.example.test/logo.png");
  assert.equal(cfg.body.data.settings.fontFamily, "rounded");
  assert.equal(cfg.body.data.settings.bubbleIcon, "sparkle");
});

test("F-19: after a downgrade the widget reverts to defaults without losing the saved settings", async () => {
  const { token, tenantId, property } = await setup({ pro: true });
  await put(token, property._id, { logoUrl: "https://cdn.example.test/logo.png", fontFamily: "mono", bubbleIcon: "mail" });
  const Tenant = require("../src/models/Tenant");
  await Tenant.findByIdAndUpdate(tenantId, { plan: "free" });

  const cfg = await init(property.widgetId);
  assert.equal(cfg.body.data.settings.logoUrl, null);
  assert.equal(cfg.body.data.settings.fontFamily, "system");
  assert.equal(cfg.body.data.settings.bubbleIcon, "chat");

  const Property = require("../src/models/Property");
  const stored = await Property.findById(property._id);
  assert.equal(stored.settings.fontFamily, "mono", "saved choice is kept for a later re-upgrade");
});

test("F-19: unsafe or unknown values are rejected by validation", async () => {
  const { token, property } = await setup({ pro: true });
  for (const bad of [
    { logoUrl: "http://insecure.example.test/x.png" },
    { logoUrl: "javascript:alert(1)" },
    { logoUrl: 'https://x.test/a" onerror="alert(1)' },
    { fontFamily: "Comic Sans; } body { display:none" },
    { bubbleIcon: "skull" },
  ]) {
    const res = await put(token, property._id, bad);
    assert.equal(res.status, 400, JSON.stringify(bad));
  }
});

test("F-19: showBranding=false is honoured for Pro, ignored for Free", async () => {
  const pro = await setup({ pro: true });
  await put(pro.token, pro.property._id, { showBranding: false });
  assert.equal((await init(pro.property.widgetId)).body.data.settings.showBranding, false);

  const free = await setup({ pro: false });
  await put(free.token, free.property._id, { showBranding: false });
  assert.equal((await init(free.property.widgetId)).body.data.settings.showBranding, true);
});

test("F-19: an admin agent on a Pro account is treated as Pro (not Free)", async () => {
  const { tenantId, property } = await setup({ pro: true });
  const Agent = require("../src/models/Agent");
  const { generateAccessToken } = require("../src/utils/jwt");
  const admin = await Agent.create({ tenantId, name: "Adm", email: `adm-${Date.now()}@example.test`, role: "admin", status: "active" });
  const agentToken = generateAccessToken({ id: admin._id.toString(), type: "agent", tokenVersion: admin.tokenVersion || 0 });

  const res = await put(agentToken, property._id, { bubbleIcon: "help" });
  assert.equal(res.status, 200);
});
