/**
 * inlet integration: audit events for account-changing actions, billing alerts
 * (payment mismatch, cron job failures) and "inlet down never breaks a request".
 * Runs against a FAKE inlet (tests/helpers/fakeInlet.js). Run with: npm test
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

const TEST_PORT = 58763;
const INLET_KEY = "sk_live_test_inlet_key";
const PRODUCT = "prd_chatflow_test";

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-inlet";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-inlet";
process.env.JWT_ACCESS_EXPIRES = "15m";
process.env.JWT_REFRESH_EXPIRES = "7d";
process.env.APP_URL = `http://localhost:${TEST_PORT}`;
process.env.APP_NAME = "ChatFlow";
process.env.CRON_SECRET = "test-cron-secret-0123456789";
process.env.EMAIL_SERVICE_URL = "http://127.0.0.1:1"; // deliberately unreachable — fire-and-forget
process.env.EMAIL_API_KEY = "test";
process.env.TRUST_PROXY = "loopback";
process.env.RATE_LIMIT_AUTH_WINDOW_MS = "60000";
process.env.RATE_LIMIT_AUTH_MAX = "1000";
process.env.RATE_LIMIT_GENERAL_WINDOW_MS = "60000";
process.env.RATE_LIMIT_GENERAL_MAX = "1000";
process.env.INLET_SECRET_KEY = INLET_KEY;
process.env.INLET_PRODUCT_ID = PRODUCT;

const { createFakeInlet, waitFor } = require("./helpers/fakeInlet");

const CRON = { "x-cron-secret": "test-cron-secret-0123456789" };
const fake = createFakeInlet({ apiKey: INLET_KEY });
let mongod, app, request, mongoose;

test.before(async () => {
  process.env.INLET_API_URL = await fake.listen();
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_inlet_test");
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
  require("../src/services/inlet.service").stopFlags();
  await fake.close();
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
  setImmediate(() => process.exit(0));
});

test.beforeEach(() => {
  fake.setMode("normal");
  fake.events.length = 0;
  fake.audits.length = 0;
});

const owner = async () => {
  const email = `own-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const reg = await request(app).post("/api/v1/auth/register").send({ name: "Owner", email, password: "correcthorse1" });
  return { token: reg.body.data.accessToken, tenantId: reg.body.data.tenant._id, email };
};
const auth = (token) => ({ Authorization: `Bearer ${token}` });
const newAgent = (tenantId, role = "agent") =>
  require("../src/models/Agent").create({ tenantId, name: "Ama", email: `ama-${Date.now()}-${Math.random()}@example.test`, role, status: "active" });
const auditFor = (action) => waitFor(() => fake.audits.find((a) => a.action === action));

// ─── audit trail ─────────────────────────────────────────────────────────────

test("agent role change is audited (permission_change, before/after, actor), name-only edit is not", async () => {
  const o = await owner();
  const agent = await newAgent(o.tenantId);

  const r = await request(app).put(`/api/v1/agents/${agent._id}`).set(auth(o.token)).send({ role: "admin" });
  assert.equal(r.status, 200);
  const a = await auditFor("agent.role_changed");
  assert.ok(a, "audit event sent");
  assert.equal(a.productId, PRODUCT);
  assert.equal(a.type, "permission_change");
  assert.equal(a.targetType, "agent");
  assert.equal(a.targetId, String(agent._id));
  assert.equal(a.before.role, "agent");
  assert.equal(a.after.role, "admin");
  assert.equal(a.actorLabel, `${o.email} (owner)`);
  assert.equal(a.actorId, undefined, "ChatFlow users aren't inlet workspace members");

  fake.audits.length = 0;
  await request(app).put(`/api/v1/agents/${agent._id}`).set(auth(o.token)).send({ name: "Ama B" });
  await request(app).put(`/api/v1/agents/${agent._id}`).set(auth(o.token)).send({ role: "admin" }); // unchanged
  await new Promise((r2) => setTimeout(r2, 200));
  assert.equal(fake.audits.length, 0, "no audit when the role didn't change");
});

test("agent removal, property deletion and account deactivation are audited", async () => {
  const o = await owner();
  const agent = await newAgent(o.tenantId);
  assert.equal((await request(app).delete(`/api/v1/agents/${agent._id}`).set(auth(o.token))).status, 200);
  const removed = await auditFor("agent.removed");
  assert.equal(removed.type, "permission_change");
  assert.equal(removed.before.role, "agent");

  const p = await request(app).post("/api/v1/properties").set(auth(o.token)).send({ name: "Alpha Site" });
  const propertyId = p.body.data.property._id;
  assert.equal((await request(app).delete(`/api/v1/properties/${propertyId}`).set(auth(o.token))).status, 200);
  const deleted = await auditFor("property.deleted");
  assert.equal(deleted.type, "admin_action");
  assert.equal(deleted.targetId, propertyId);
  assert.equal(deleted.before.name, "Alpha Site");

  assert.equal((await request(app).delete("/api/v1/tenant").set(auth(o.token)).send({ password: "correcthorse1" })).status, 200);
  const deactivated = await auditFor("tenant.account_deactivated");
  assert.equal(deactivated.targetId, o.tenantId);
  assert.deepEqual(deactivated.after, { isActive: false });
});

test("an admin agent is labelled as such", async () => {
  const o = await owner();
  const admin = await newAgent(o.tenantId, "admin");
  admin.password = "correcthorse1";
  await admin.save();
  const login = await request(app).post("/api/v1/auth/login").send({ email: admin.email, password: "correcthorse1" });
  const target = await newAgent(o.tenantId);
  await request(app).delete(`/api/v1/agents/${target._id}`).set(auth(login.body.data.accessToken));
  const a = await auditFor("agent.removed");
  assert.equal(a.actorLabel, `${admin.email} (admin)`);
});

// ─── alerts ──────────────────────────────────────────────────────────────────

test("a Conduit amount mismatch raises one critical custom_alert per payment", async () => {
  const o = await owner();
  const Payment = require("../src/models/Payment");
  const billing = require("../src/services/billing.service");
  const payment = await Payment.create({
    tenantId: o.tenantId, kind: "pro_term", term: "1m", amountPesewas: 300, currency: "GHS",
    method: "momo", status: "processing", idempotencyKey: `k-${Date.now()}`, conduitRef: "TXN-TEST-1",
  });

  const r = await billing.handleOutcome(payment, { status: "completed", amount: 0.01, currency: "GHS" });
  assert.equal(r.mismatch, true);
  const ev = await waitFor(() => fake.events[0]);
  assert.equal(ev.module, "alert");
  assert.equal(ev.type, "custom_alert");
  assert.equal(ev.severity, "critical");
  assert.equal(ev.dedupeKey, `chatflow-payment-mismatch-${payment._id}`);
  assert.equal(ev.payload.paymentId, String(payment._id));
  assert.match(ev.payload.title, /needs review/);
});

test("cron: a failing reconcile raises health_check_failed; poll errors raise error_spike", async () => {
  const billingJobs = require("../src/services/billingJobs.service");
  const original = billingJobs.reconcilePayments;
  try {
    billingJobs.reconcilePayments = async () => { throw new Error("db gone"); };
    assert.equal((await request(app).post("/api/v1/cron/billing/reconcile").set(CRON)).status, 500);
    const failed = await waitFor(() => fake.events[0]);
    assert.equal(failed.type, "health_check_failed");
    assert.equal(failed.severity, "high");
    assert.equal(failed.dedupeKey, "chatflow-billing-reconcile");
    assert.equal(failed.payload.checkName, "billing-reconcile");

    fake.events.length = 0;
    billingJobs.reconcilePayments = async () => ({ checked: 4, errors: 3 });
    assert.equal((await request(app).post("/api/v1/cron/billing/reconcile").set(CRON)).status, 200);
    const spike = await waitFor(() => fake.events[0]);
    assert.equal(spike.type, "error_spike");
    assert.equal(spike.payload.errorType, "conduit_poll_failed");
    assert.equal(spike.payload.count, 3);

    fake.events.length = 0;
    billingJobs.reconcilePayments = async () => ({ checked: 4, errors: 0 });
    await request(app).post("/api/v1/cron/billing/reconcile").set(CRON);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(fake.events.length, 0, "a clean run sends nothing");
  } finally {
    billingJobs.reconcilePayments = original;
  }
});

test("cron: a failing expiry run raises health_check_failed", async () => {
  const billingJobs = require("../src/services/billingJobs.service");
  const original = billingJobs.runExpiry;
  try {
    billingJobs.runExpiry = async () => { throw new Error("boom"); };
    assert.equal((await request(app).post("/api/v1/cron/billing/expire").set(CRON)).status, 500);
    const ev = await waitFor(() => fake.events[0]);
    assert.equal(ev.dedupeKey, "chatflow-billing-expire");
  } finally {
    billingJobs.runExpiry = original;
  }
});

// ─── failure isolation ───────────────────────────────────────────────────────

test("inlet down: requests still succeed and the service reports false instead of throwing", async () => {
  fake.setMode("down");
  const inlet = require("../src/services/inlet.service");
  const o = await owner();
  const agent = await newAgent(o.tenantId);
  assert.equal((await request(app).put(`/api/v1/agents/${agent._id}`).set(auth(o.token)).send({ role: "admin" })).status, 200);
  assert.equal(await inlet.alert({ type: "custom_alert", severity: "low", dedupeKey: "x", payload: { title: "t" } }), false);
  assert.equal(await inlet.audit({ type: "admin_action", actorLabel: "a", action: "b", targetType: "c", targetId: "d" }), false);
});

test("unconfigured: every call is a no-op and flags return their fallback", async () => {
  const inlet = require("../src/services/inlet.service");
  const saved = process.env.INLET_SECRET_KEY;
  delete process.env.INLET_SECRET_KEY;
  try {
    const before = fake.requests.length;
    assert.equal(inlet.isConfigured(), false);
    assert.equal(await inlet.alert({ type: "custom_alert", severity: "low", payload: { title: "t" } }), false);
    assert.equal(await inlet.audit({ type: "admin_action", actorLabel: "a", action: "b", targetType: "c", targetId: "d" }), false);
    assert.equal(await inlet.startFlags(), false);
    assert.equal(inlet.isFlagEnabled("anything", { fallback: true }), true);
    assert.equal(inlet.isFlagEnabled("anything"), false);
    assert.equal(fake.requests.length, before, "nothing reached inlet");
  } finally {
    process.env.INLET_SECRET_KEY = saved;
  }
});

test("flags: kill switch, per-tenant rollout and fail-open fallback", async () => {
  const inlet = require("../src/services/inlet.service");
  inlet.stopFlags();
  fake.setFlags([
    { key: "ai-auto-reply", enabled: true, rolloutPercent: 100, rules: [], killSwitch: true },
    { key: "half", enabled: true, rolloutPercent: 50, rules: [], killSwitch: false },
  ]);
  assert.equal(await inlet.startFlags(), true);
  try {
    assert.equal(inlet.isFlagEnabled("ai-auto-reply", { stableUserId: "t1", fallback: true }), false, "kill switch wins over fallback");
    assert.equal(inlet.isFlagEnabled("missing", { fallback: true }), true, "unknown flag → fallback");
    assert.equal(inlet.isFlagEnabled("half", { fallback: true }), false, "partial rollout with no user id is closed");
    const answers = new Set(Array.from({ length: 40 }, (_, i) => inlet.isFlagEnabled("half", { stableUserId: `tenant-${i}` })));
    assert.deepEqual([...answers].sort(), [false, true], "50% rollout splits tenants");
    assert.equal(inlet.isFlagEnabled("half", { stableUserId: "tenant-7" }), inlet.isFlagEnabled("half", { stableUserId: "tenant-7" }), "deterministic");
  } finally {
    inlet.stopFlags();
  }
});

test("flags: inlet down at boot → fallbacks, then a retry picks the flags up", async () => {
  const inlet = require("../src/services/inlet.service");
  inlet.stopFlags();
  fake.setMode("down");
  assert.equal(await inlet.startFlags(), false);
  assert.equal(inlet.isFlagEnabled("ai-auto-reply", { fallback: true }), true);
  fake.setMode("normal");
  fake.setFlags([{ key: "ai-auto-reply", enabled: true, rolloutPercent: 100, rules: [], killSwitch: true }]);
  assert.equal(await inlet.startFlags(), true, "the retry path is the same call");
  assert.equal(inlet.isFlagEnabled("ai-auto-reply", { fallback: true }), false);
  inlet.stopFlags();
});
