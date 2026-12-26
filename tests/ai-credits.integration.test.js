/**
 * AI auto-reply Phase A3 — credits: atomic reserve/refund/adjust, ledger integrity,
 * admin grant, tenant balance view. No model involved. Run with: npm test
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

const TEST_PORT = 58742;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-aicredits";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-aicredits";
process.env.JWT_ACCESS_EXPIRES = "15m";
process.env.JWT_REFRESH_EXPIRES = "7d";
process.env.APP_URL = `http://localhost:${TEST_PORT}`;
process.env.APP_NAME = "ChatFlow";
process.env.SUPER_ADMIN_TOKEN = "test-admin-token-0123456789";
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

test.before(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_aicredits_test");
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

const credits = () => require("../src/services/aiCredits.service");
const Ledger = () => require("../src/models/AiCreditLedger");
const Tenant = () => require("../src/models/Tenant");
async function newTenant(balance = 0) {
  const email = `own-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const reg = await request(app).post("/api/v1/auth/register").send({ name: "Owner", email, password: "correcthorse1" });
  const tenantId = reg.body.data.tenant._id;
  if (balance) await Tenant().findByIdAndUpdate(tenantId, { aiReplyCredits: balance });
  return { token: reg.body.data.accessToken, tenantId };
}
const ledgerSum = async (tenantId) => (await Ledger().find({ tenantId })).reduce((a, r) => a + r.delta, 0);

test("reserve takes one credit and writes a ledger row; refuses at zero", async () => {
  const t = await newTenant(1);
  const r = await credits().reserve(t.tenantId, { ref: "conv1" });
  assert.equal(r.ok, true);
  assert.equal(r.balance, 0);
  assert.equal(await credits().getBalance(t.tenantId), 0);
  assert.equal((await credits().reserve(t.tenantId)).ok, false);
  const rows = await Ledger().find({ tenantId: t.tenantId });
  assert.equal(rows.length, 1);
  assert.equal(rows[0].reason, "reply");
  assert.equal(rows[0].delta, -1);
});

test("50 concurrent reservations against a balance of 10 succeed exactly 10 times and never go negative", async () => {
  const t = await newTenant(10);
  const results = await Promise.all(Array.from({ length: 50 }, () => credits().reserve(t.tenantId)));
  assert.equal(results.filter((r) => r.ok).length, 10);
  assert.equal(await credits().getBalance(t.tenantId), 0);
  assert.equal(await Ledger().countDocuments({ tenantId: t.tenantId, reason: "reply" }), 10);
  assert.equal(await ledgerSum(t.tenantId), -10);
});

test("a reservation is refunded exactly once, even when refunds race", async () => {
  const t = await newTenant(2);
  const r = await credits().reserve(t.tenantId);
  const outcomes = await Promise.all(Array.from({ length: 8 }, () => credits().refund(t.tenantId, r.reservationId)));
  assert.equal(outcomes.filter(Boolean).length, 1);
  assert.equal(await credits().getBalance(t.tenantId), 2, "back to the starting balance, not above it");
  assert.equal(await Ledger().countDocuments({ tenantId: t.tenantId, reason: "refund" }), 1);
  assert.equal(await credits().refund(t.tenantId, r.reservationId), false, "a later refund is also refused");
});

test("a refund can't be claimed for another tenant's reservation or a non-reply row", async () => {
  const a = await newTenant(1); const b = await newTenant(1);
  const ra = await credits().reserve(a.tenantId);
  assert.equal(await credits().refund(b.tenantId, ra.reservationId), false);
  assert.equal(await credits().getBalance(b.tenantId), 1);
  await credits().adjust(a.tenantId, 5, { reason: "admin" });
  const grant = await Ledger().findOne({ tenantId: a.tenantId, reason: "admin" });
  assert.equal(await credits().refund(a.tenantId, grant._id), false, "only reservations are refundable");
});

test("adjust: grants add, removals never go below zero, bad amounts are refused", async () => {
  const t = await newTenant(3);
  assert.deepEqual(await credits().adjust(t.tenantId, 10, { reason: "purchase", ref: "pay1" }), { ok: true, balance: 13 });
  assert.deepEqual(await credits().adjust(t.tenantId, -13, { reason: "admin" }), { ok: true, balance: 0 });
  assert.equal((await credits().adjust(t.tenantId, -1, { reason: "admin" })).ok, false);
  for (const bad of [0, 1.5, "5", 2000000, NaN]) await assert.rejects(() => credits().adjust(t.tenantId, bad, { reason: "admin" }));
  await assert.rejects(() => credits().adjust(t.tenantId, 1, { reason: "reply" }), /invalid reason/);
});

test("ledger always reconciles: sum of deltas equals the balance after any mix of operations", async () => {
  const t = await newTenant(0);
  await credits().adjust(t.tenantId, 20, { reason: "purchase", ref: "pay-test-1" });
  const rs = await Promise.all(Array.from({ length: 12 }, () => credits().reserve(t.tenantId)));
  await Promise.all(rs.slice(0, 5).map((r) => credits().refund(t.tenantId, r.reservationId)));
  await credits().adjust(t.tenantId, -3, { reason: "admin" });
  assert.equal(await ledgerSum(t.tenantId), await credits().getBalance(t.tenantId));
  assert.equal(await credits().getBalance(t.tenantId), 20 - 12 + 5 - 3);
});

test("operator can grant/remove credits (reason required, audited); tenant JWT can't", async () => {
  const t = await newTenant(0);
  const url = `/api/v1/admin/tenants/${t.tenantId}/ai-credits`;
  assert.equal((await request(app).post(url).send({ amount: 5, reason: "x" })).status, 401);
  assert.equal((await request(app).post(url).set("Authorization", `Bearer ${t.token}`).send({ amount: 5, reason: "x" })).status, 401);
  assert.equal((await request(app).post(url).set(ADMIN).send({ amount: 5 })).status, 400, "reason required");
  assert.equal((await request(app).post(url).set(ADMIN).send({ amount: 0, reason: "x" })).status, 400);
  assert.equal((await request(app).post(url).set(ADMIN).send({ amount: 1.5, reason: "x" })).status, 400);

  const ok = await request(app).post(url).set(ADMIN).send({ amount: 25, reason: "launch bonus" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.balance, 25);
  assert.equal((await request(app).post(url).set(ADMIN).send({ amount: -100, reason: "too much" })).status, 400);
  assert.equal((await request(app).post(`/api/v1/admin/tenants/${new mongoose.Types.ObjectId()}/ai-credits`).set(ADMIN).send({ amount: 1, reason: "x" })).status, 404);

  const billing = await request(app).get(`/api/v1/admin/tenants/${t.tenantId}/billing`).set(ADMIN);
  assert.equal(billing.body.data.aiCredits.balance, 25);
  assert.equal(billing.body.data.aiCredits.ledger[0].actor, "admin-token");
  assert.match(billing.body.data.aiCredits.ledger[0].note, /launch bonus/);
});

test("tenant sees only their own balance and ledger", async () => {
  const a = await newTenant(4); const b = await newTenant(9);
  await credits().reserve(a.tenantId);
  const res = await request(app).get("/api/v1/billing/ai-credits").set("Authorization", `Bearer ${a.token}`);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.balance, 3);
  assert.equal(res.body.data.ledger.length, 1);
  assert.equal(res.body.data.ledger[0].delta, -1);
  const other = await request(app).get("/api/v1/billing/ai-credits").set("Authorization", `Bearer ${b.token}`);
  assert.equal(other.body.data.balance, 9);
  assert.equal(other.body.data.ledger.length, 0);
});
