/**
 * Entitlement core (Pass 3 / Phase 3.1, PAYMENTS_PLAN.md §5–6, closes F-05 and
 * the F-09 minimum): expiry + grace enforced in one place, admin agents
 * resolved to their tenant's real plan, PlanChange audit log, admin override.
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

const TEST_PORT = 58738;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-entitlement";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-entitlement";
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

let mongod, app, request, mongoose;
const ADMIN = { "x-admin-token": "test-admin-token-0123456789" };
const DAY = 24 * 60 * 60 * 1000;

test.before(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_entitlement_test");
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

async function newTenant(planFields = {}) {
  const Tenant = require("../src/models/Tenant");
  const email = `own-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const reg = await request(app).post("/api/v1/auth/register").send({ name: "Owner", email, password: "correcthorse1" });
  const token = reg.body.data.accessToken;
  const tenantId = reg.body.data.tenant._id;
  if (Object.keys(planFields).length) await Tenant.findByIdAndUpdate(tenantId, planFields);
  const r = await request(app).post("/api/v1/properties").set("Authorization", `Bearer ${token}`).send({ name: "Site" });
  return { token, tenantId, email, property: r.body.data.property, regTenant: reg.body.data.tenant };
}

// ─── pure logic ────────────────────────────────────────────────────────────

test("isProActive: free, no-expiry pro, in-term, in-grace, past-grace", () => {
  const { isProActive } = require("../src/services/entitlement.service");
  const now = new Date("2026-06-15T00:00:00Z");
  const t = (plan, days) => ({ plan, planExpiresAt: days === null ? null : new Date(now.getTime() + days * DAY) });
  assert.equal(isProActive(t("free", null), now), false);
  assert.equal(isProActive(t("free", 10), now), false, "free with a future expiry is still free");
  assert.equal(isProActive(t("pro", null), now), true, "null expiry = manually granted, never lapses");
  assert.equal(isProActive(t("pro", 5), now), true);
  assert.equal(isProActive(t("pro", -2), now), true, "2 days past expiry is inside the 3-day grace");
  assert.equal(isProActive(t("pro", -4), now), false, "4 days past expiry is past grace");
  assert.equal(isProActive(null, now), false);
});

// ─── enforcement ───────────────────────────────────────────────────────────

const putSettings = (token, id, settings) =>
  request(app).put(`/api/v1/properties/${id}`).set("Authorization", `Bearer ${token}`).send({ settings });

test("F-05: a Pro tenant past expiry + grace loses Pro features; inside grace keeps them", async () => {
  const lapsed = await newTenant({ plan: "pro", planExpiresAt: new Date(Date.now() - 10 * DAY) });
  const res = await putSettings(lapsed.token, lapsed.property._id, { bubbleIcon: "help" });
  assert.equal(res.status, 403);

  const inGrace = await newTenant({ plan: "pro", planExpiresAt: new Date(Date.now() - 1 * DAY) });
  assert.equal((await putSettings(inGrace.token, inGrace.property._id, { bubbleIcon: "help" })).status, 200);

  const forever = await newTenant({ plan: "pro", planExpiresAt: null });
  assert.equal((await putSettings(forever.token, forever.property._id, { bubbleIcon: "help" })).status, 200);
});

test("F-05: a lapsed tenant's public widget reverts to defaults but keeps saved choices", async () => {
  const t = await newTenant({ plan: "pro", planExpiresAt: new Date(Date.now() + 30 * DAY) });
  await putSettings(t.token, t.property._id, { fontFamily: "mono" });
  assert.equal((await request(app).get(`/api/v1/widget/init/${t.property.widgetId}`)).body.data.settings.fontFamily, "mono");

  const Tenant = require("../src/models/Tenant");
  await Tenant.findByIdAndUpdate(t.tenantId, { planExpiresAt: new Date(Date.now() - 10 * DAY) });
  assert.equal((await request(app).get(`/api/v1/widget/init/${t.property.widgetId}`)).body.data.settings.fontFamily, "system");
  const Property = require("../src/models/Property");
  assert.equal((await Property.findById(t.property._id)).settings.fontFamily, "mono");
});

test("F-05: a lapsed tenant hits the Free property limit again", async () => {
  const t = await newTenant({ plan: "pro", planExpiresAt: new Date(Date.now() - 10 * DAY) });
  const res = await request(app).post("/api/v1/properties").set("Authorization", `Bearer ${t.token}`).send({ name: "Second" });
  assert.equal(res.status, 403);
  assert.match(res.body.message, /Free plan allows only 1 property/);
});

test("Phase 3.1: admin agents on a Pro account are not treated as Free by the limit middlewares", async () => {
  const t = await newTenant({ plan: "pro", planExpiresAt: new Date(Date.now() + 30 * DAY) });
  const Agent = require("../src/models/Agent");
  const { generateAccessToken } = require("../src/utils/jwt");
  const admin = await Agent.create({ tenantId: t.tenantId, name: "Adm", email: `adm-${Date.now()}@example.test`, role: "admin", status: "active" });
  const agentToken = generateAccessToken({ id: admin._id.toString(), type: "agent", tokenVersion: admin.tokenVersion || 0 });

  // Property limit (Free = 1; tenant already has 1)
  const prop = await request(app).post("/api/v1/properties").set("Authorization", `Bearer ${agentToken}`).send({ name: "Second" });
  assert.equal(prop.status, 201, prop.text);

  // Agent limit (Free = 3): fill to 3 then invite a 4th as the admin agent
  for (let i = 0; i < 2; i++) {
    await Agent.create({ tenantId: t.tenantId, name: `A${i}`, email: `a${i}-${Date.now()}@example.test`, role: "agent", status: "active" });
  }
  const invite = await request(app).post("/api/v1/agents/invite").set("Authorization", `Bearer ${agentToken}`)
    .send({ name: "Fourth", email: `fourth-${Date.now()}@example.test`, role: "agent" });
  assert.equal(invite.status, 201, invite.text);
});

test("Phase 3.1: tenant profile exposes effectivePlan and proEndsAt", async () => {
  const t = await newTenant({ plan: "pro", planExpiresAt: new Date(Date.now() - 10 * DAY) });
  const Tenant = require("../src/models/Tenant");
  const obj = (await Tenant.findById(t.tenantId)).toSafeObject();
  assert.equal(obj.plan, "pro", "raw stored plan is untouched");
  assert.equal(obj.effectivePlan, "free");
  assert.ok(obj.proEndsAt);
  assert.equal(t.regTenant.effectivePlan, "free", "register response also carries it");
});

// ─── admin override + PlanChange log ───────────────────────────────────────

const patchPlan = (id, body, headers = ADMIN) =>
  request(app).patch(`/api/v1/admin/tenants/${id}/plan`).set(headers).send(body);

test("admin API: fails closed without a configured/valid token", async () => {
  const t = await newTenant();
  assert.equal((await patchPlan(t.tenantId, { plan: "pro", reason: "x" }, {})).status, 401);
  assert.equal((await patchPlan(t.tenantId, { plan: "pro", reason: "x" }, { "x-admin-token": "wrong-token-wrong-token" })).status, 401);
  const saved = process.env.SUPER_ADMIN_TOKEN;
  delete process.env.SUPER_ADMIN_TOKEN;
  assert.equal((await patchPlan(t.tenantId, { plan: "pro", reason: "x" })).status, 503);
  process.env.SUPER_ADMIN_TOKEN = saved;
  // A tenant's own JWT is not an admin credential
  assert.equal((await patchPlan(t.tenantId, { plan: "pro", reason: "x" }, { Authorization: `Bearer ${t.token}` })).status, 401);
});

test("admin API: override grants Pro, writes a PlanChange row, and takes effect immediately", async () => {
  const t = await newTenant();
  const expires = new Date(Date.now() + 30 * DAY).toISOString();
  const res = await patchPlan(t.tenantId, { plan: "pro", planExpiresAt: expires, reason: "Paid via MoMo, webhook missed (ref 123)" });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.changed, true);
  assert.equal(res.body.data.tenant.effectivePlan, "pro");

  assert.equal((await putSettings(t.token, t.property._id, { bubbleIcon: "help" })).status, 200);

  const billing = await request(app).get(`/api/v1/admin/tenants/${t.tenantId}/billing`).set(ADMIN);
  assert.equal(billing.status, 200);
  const [latest] = billing.body.data.planChanges;
  assert.equal(latest.source, "admin");
  assert.equal(latest.from.plan, "free");
  assert.equal(latest.to.plan, "pro");
  assert.match(latest.reason, /webhook missed/);
});

test("admin API: no-op is reported, free clears the expiry, bad input is rejected", async () => {
  const t = await newTenant();
  const expires = new Date(Date.now() + 30 * DAY).toISOString();
  await patchPlan(t.tenantId, { plan: "pro", planExpiresAt: expires, reason: "grant" });
  const again = await patchPlan(t.tenantId, { plan: "pro", planExpiresAt: expires, reason: "grant again" });
  assert.equal(again.body.data.changed, false);

  const down = await patchPlan(t.tenantId, { plan: "free", planExpiresAt: expires, reason: "chargeback" });
  assert.equal(down.body.data.tenant.planExpiresAt, null);

  assert.equal((await patchPlan(t.tenantId, { plan: "gold", reason: "x" })).status, 400);
  assert.equal((await patchPlan(t.tenantId, { plan: "pro" })).status, 400, "reason is required");
  assert.equal((await patchPlan(t.tenantId, { plan: "pro", planExpiresAt: "not-a-date", reason: "x" })).status, 400);
  assert.equal((await patchPlan("not-an-id", { plan: "pro", reason: "x" })).status, 400);
  assert.equal((await patchPlan(new mongoose.Types.ObjectId().toString(), { plan: "pro", reason: "x" })).status, 404);
});

test("admin API: tenant lookup by email", async () => {
  const t = await newTenant();
  const res = await request(app).get(`/api/v1/admin/tenants?email=${encodeURIComponent(t.email)}`).set(ADMIN);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.tenants[0]._id, t.tenantId);
});
