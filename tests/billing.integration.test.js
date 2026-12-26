/**
 * Billing checkout + Conduit webhook (Pass 3 / Phase 3.2), tested against a
 * FAKE Conduit server (tests/helpers/fakeConduit.js) — no real provider or
 * money involved. Run with: npm test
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

const TEST_PORT = 58739;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-billing";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-billing";
process.env.JWT_ACCESS_EXPIRES = "15m";
process.env.JWT_REFRESH_EXPIRES = "7d";
process.env.APP_URL = `http://localhost:${TEST_PORT}`;
process.env.APP_NAME = "ChatFlow";
process.env.SUPER_ADMIN_TOKEN = "test-admin-token-0123456789";
process.env.RATE_LIMIT_CHECKOUT_MAX = "1000";
process.env.EMAIL_SERVICE_URL = "http://127.0.0.1:1"; // deliberately unreachable — fire-and-forget
process.env.EMAIL_API_KEY = "test";
process.env.TRUST_PROXY = "loopback";
process.env.RATE_LIMIT_AUTH_WINDOW_MS = "60000";
process.env.RATE_LIMIT_AUTH_MAX = "1000";
process.env.RATE_LIMIT_GENERAL_WINDOW_MS = "60000";
process.env.RATE_LIMIT_GENERAL_MAX = "1000";

const { createFakeConduit } = require("./helpers/fakeConduit");

const API_KEY = "sk_test_fakekey";
const WH_SECRET = "whsec_fake_secret_value";
const PRICES = { "1m": 1000, "3m": 2700, "12m": 9900 }; // pesewas: GHS 10.00 / 27.00 / 99.00 (test values only)
const DAY = 24 * 60 * 60 * 1000;

let mongod, app, request, mongoose, fake, keyN = 0;

test.before(async () => {
  fake = createFakeConduit({ apiKey: API_KEY, webhookSecret: WH_SECRET });
  process.env.CONDUIT_BASE_URL = await fake.start();
  process.env.CONDUIT_API_KEY = API_KEY;
  process.env.CONDUIT_WEBHOOK_SECRET = WH_SECRET;
  process.env.BILLING_PRICES_PESEWAS = JSON.stringify(PRICES);
  delete process.env.BILLING_CALLBACK_URL;

  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_billing_test");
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
  await fake.close();
  setImmediate(() => process.exit(0));
});

test.beforeEach(() => fake.setMode("normal"));

async function newTenant(planFields = {}) {
  const Tenant = require("../src/models/Tenant");
  const email = `own-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const reg = await request(app).post("/api/v1/auth/register").send({ name: "Owner", email, password: "correcthorse1" });
  const tenantId = reg.body.data.tenant._id;
  if (Object.keys(planFields).length) await Tenant.findByIdAndUpdate(tenantId, planFields);
  return { token: reg.body.data.accessToken, tenantId, email };
}

const key = () => `test-key-${Date.now()}-${++keyN}`;
const checkout = (t, body = {}, idem = key()) =>
  request(app).post("/api/v1/billing/checkout").set("Authorization", `Bearer ${t.token}`).set("Idempotency-Key", idem)
    .send({ term: "1m", method: "momo", phone: "0241234567", network: "MTN", ...body });
const deliver = (raw, signature) =>
  request(app).post("/api/v1/webhooks/conduit").set("Content-Type", "application/json")
    .set(signature === undefined ? {} : { "X-Conduit-Signature": signature }).send(raw);
const tenantDoc = (id) => require("../src/models/Tenant").findById(id);
const paymentDoc = (id) => require("../src/models/Payment").findById(id);

// Start a MoMo checkout and return { payment (view), ref }.
async function startPaid(t, body, idem) {
  const res = await checkout(t, body, idem);
  assert.equal(res.status, 201, res.text);
  const p = res.body.data.payment;
  const doc = await paymentDoc(p._id);
  return { payment: p, ref: doc.conduitRef, doc };
}

// ─── pure ──────────────────────────────────────────────────────────────────

test("addMonths clamps to month end and handles year rollover", () => {
  const { addMonths } = require("../src/services/billing.service");
  assert.equal(addMonths(new Date("2026-01-31T10:00:00Z"), 1).toISOString(), "2026-02-28T10:00:00.000Z");
  assert.equal(addMonths(new Date("2028-01-31T10:00:00Z"), 1).toISOString(), "2028-02-29T10:00:00.000Z");
  assert.equal(addMonths(new Date("2026-11-15T00:00:00Z"), 3).toISOString(), "2027-02-15T00:00:00.000Z");
  assert.equal(addMonths(new Date("2026-06-15T00:00:00Z"), 12).toISOString(), "2027-06-15T00:00:00.000Z");
});

// ─── plans + availability ──────────────────────────────────────────────────

test("plans lists configured terms; billing is unavailable (503) until configured", async () => {
  const t = await newTenant();
  const plans = await request(app).get("/api/v1/billing/plans").set("Authorization", `Bearer ${t.token}`);
  assert.equal(plans.status, 200);
  assert.equal(plans.body.data.available, true);
  assert.deepEqual(plans.body.data.terms.map((x) => x.term), ["1m", "3m", "12m"]);
  assert.equal(plans.body.data.current.effectivePlan, "free");

  const saved = process.env.BILLING_PRICES_PESEWAS;
  delete process.env.BILLING_PRICES_PESEWAS;
  const res = await checkout(t);
  process.env.BILLING_PRICES_PESEWAS = saved;
  assert.equal(res.status, 503);
  assert.equal(res.body.code, "BILLING_UNAVAILABLE");
});

// ─── checkout ──────────────────────────────────────────────────────────────

test("MoMo checkout: server-side amount in GHS, idempotency + metadata sent, phone stored as last4 only", async () => {
  const t = await newTenant();
  const { payment, doc } = await startPaid(t, { term: "3m", phone: "0241234567" });
  assert.equal(payment.status, "processing");
  assert.equal(payment.amountPesewas, 2700);
  assert.equal(payment.phoneLast4, "4567");
  assert.equal(doc.phoneLast4, "4567");
  assert.ok(!JSON.stringify(doc.toObject()).includes("0241234567"), "full phone must not be stored");

  const call = fake.lastCall("/payments/initiate");
  assert.equal(call.body.amount, 27, "Conduit takes major units");
  assert.equal(call.body.currency, "GHS");
  assert.equal(call.body.network, "MTN");
  assert.equal(call.headers["idempotency-key"], `cf-${payment._id}`);
  assert.equal(call.body.metadata.paymentId, String(payment._id));
  assert.equal((await tenantDoc(t.tenantId)).plan, "free", "no entitlement until the webhook confirms");
});

test("the client can't choose the price — only a configured term", async () => {
  const t = await newTenant();
  const res = await checkout(t, { term: "1m", amount: 1, amountPesewas: 1 });
  assert.equal(res.status, 201);
  assert.equal(res.body.data.payment.amountPesewas, 1000);
  assert.equal((await checkout(t, { term: "6m" })).status, 400);
});

test("validation + auth: missing idempotency key, bad phone/network, agent role, no token", async () => {
  const t = await newTenant();
  const noKey = await request(app).post("/api/v1/billing/checkout").set("Authorization", `Bearer ${t.token}`)
    .send({ term: "1m", method: "momo", phone: "0241234567", network: "MTN" });
  assert.equal(noKey.status, 400);
  assert.equal((await checkout(t, { phone: "abc" })).status, 400);
  assert.equal((await checkout(t, { network: "VODAFONE" })).status, 400);
  assert.equal((await request(app).post("/api/v1/billing/checkout").send({})).status, 401);

  const Agent = require("../src/models/Agent");
  const { generateAccessToken } = require("../src/utils/jwt");
  const a = await Agent.create({ tenantId: t.tenantId, name: "Ag", email: `ag-${Date.now()}@example.test`, role: "agent", status: "active" });
  const agentToken = generateAccessToken({ id: a._id.toString(), type: "agent", tokenVersion: a.tokenVersion || 0 });
  const res = await checkout({ token: agentToken });
  assert.equal(res.status, 403, "plain agents can't buy");
});

test("idempotency: replay returns the same payment with ONE provider call; key reuse for a different request is 409", async () => {
  const t = await newTenant();
  const idem = key();
  const before = fake.countCalls("/payments/initiate");
  const a = await checkout(t, {}, idem);
  const b = await checkout(t, {}, idem);
  assert.equal(a.status, 201);
  assert.equal(b.body.data.payment._id, a.body.data.payment._id);
  assert.equal(fake.countCalls("/payments/initiate") - before, 1);
  assert.equal((await checkout(t, { term: "3m" }, idem)).status, 409);
});

test("a second checkout while one is in flight is refused (409) with the existing payment id", async () => {
  const t = await newTenant();
  const a = await checkout(t);
  const b = await checkout(t);
  assert.equal(b.status, 409);
  assert.equal(b.body.code, "PAYMENT_IN_PROGRESS");
  assert.equal(b.body.paymentId, a.body.data.payment._id);
});

test("provider down: 502 retryable, row stays initiated; retry with the same key completes without a duplicate", async () => {
  const t = await newTenant();
  const idem = key();
  fake.setMode("down");
  const down = await checkout(t, {}, idem);
  assert.equal(down.status, 502);
  assert.equal(down.body.retryable, true);
  assert.equal((await paymentDoc(down.body.paymentId)).status, "initiated");

  fake.setMode("normal");
  const retry = await checkout(t, {}, idem);
  assert.equal(retry.status, 201);
  assert.equal(retry.body.data.payment._id, down.body.paymentId, "same order, not a new one");
  assert.equal(retry.body.data.payment.status, "processing");
});

test("provider rejects (4xx): payment marked failed and the tenant can try again", async () => {
  const t = await newTenant();
  fake.setMode("reject");
  const res = await checkout(t);
  assert.equal(res.status, 422);
  assert.equal(res.body.code, "PAYMENT_REJECTED");
  assert.equal((await paymentDoc(res.body.paymentId)).status, "failed");
  fake.setMode("normal");
  assert.equal((await checkout(t)).status, 201, "a failed payment doesn't block a new attempt");
});

test("provider refuses the charge (Conduit 502 'Payment provider error'): definitive — payment failed, and a fresh checkout is NOT blocked", async () => {
  const t = await newTenant();
  fake.setMode("providerError");
  const res = await checkout(t);
  assert.equal(res.status, 422);
  assert.equal(res.body.code, "PAYMENT_REJECTED");
  assert.equal(res.body.correlationId, "corr-fake-1");
  assert.match(res.body.message, /Check the mobile money number/);
  assert.equal((await paymentDoc(res.body.paymentId)).status, "failed");

  fake.setMode("normal");
  assert.equal((await checkout(t)).status, 201, "a refused payment must not hold the in-flight lock");
});

test("OTP edge case: wrong code is 422 INVALID_OTP, right code moves to processing", async () => {
  const t = await newTenant();
  fake.setMode("otp");
  const { payment } = await startPaid(t);
  assert.equal(payment.status, "otp_required");
  const bad = await request(app).post(`/api/v1/billing/checkout/${payment._id}/otp`).set("Authorization", `Bearer ${t.token}`).send({ otpCode: "000000" });
  assert.equal(bad.status, 422);
  assert.equal(bad.body.code, "INVALID_OTP");
  const good = await request(app).post(`/api/v1/billing/checkout/${payment._id}/otp`).set("Authorization", `Bearer ${t.token}`).send({ otpCode: "123456" });
  assert.equal(good.status, 200);
  assert.equal(good.body.data.payment.status, "processing");
});

test("card checkout: unavailable without a callback URL; with one, returns a hosted checkoutUrl and uses the tenant email", async () => {
  const t = await newTenant();
  assert.equal((await checkout(t, { method: "card" })).status, 400);

  process.env.BILLING_CALLBACK_URL = "https://app.example.test/billing/callback";
  try {
    const res = await checkout(t, { method: "card" });
    assert.equal(res.status, 201, res.text);
    assert.match(res.body.data.payment.checkoutUrl, /^https:\/\/checkout\.fake\.test\//);
    const call = fake.lastCall("/payments/checkout");
    assert.equal(call.body.email, t.email);
    assert.match(call.body.callbackUrl, /^https:\/\/app\.example\.test\/billing\/callback\?paymentId=[0-9a-f]{24}$/);
  } finally {
    delete process.env.BILLING_CALLBACK_URL;
  }
});

test("a tenant with Pro-no-expiry can't buy a term (it would shorten their plan)", async () => {
  const t = await newTenant({ plan: "pro", planExpiresAt: null });
  const res = await checkout(t);
  assert.equal(res.status, 409);
  assert.equal(res.body.code, "ALREADY_PRO_NO_EXPIRY");
});

test("tenants can't see or refresh each other's payments", async () => {
  const a = await newTenant();
  const b = await newTenant();
  const { payment } = await startPaid(a);
  const get = await request(app).get(`/api/v1/billing/payments/${payment._id}`).set("Authorization", `Bearer ${b.token}`);
  assert.equal(get.status, 404);
  const refresh = await request(app).post(`/api/v1/billing/payments/${payment._id}/refresh`).set("Authorization", `Bearer ${b.token}`);
  assert.equal(refresh.status, 404);
  const list = await request(app).get("/api/v1/billing/payments").set("Authorization", `Bearer ${b.token}`);
  assert.equal(list.body.data.payments.length, 0);
});

// ─── webhook: signature ────────────────────────────────────────────────────

test("webhook rejects missing, wrong, and tampered signatures", async () => {
  const t = await newTenant();
  const { ref } = await startPaid(t);
  const { raw, signature } = fake.webhook(ref);
  assert.equal((await deliver(raw)).status, 401, "no signature");
  assert.equal((await deliver(raw, "deadbeef")).status, 401, "wrong signature");
  assert.equal((await deliver(raw, fake.sign(raw, "another-secret"))).status, 401, "signed with the wrong secret");
  const tampered = raw.replace('"amount":10', '"amount":1');
  assert.equal((await deliver(tampered, signature)).status, 401, "body changed after signing");
  assert.equal((await tenantDoc(t.tenantId)).plan, "free");
});

test("webhook ignores unknown refs and non-payment events with 200 (so Conduit won't retry forever)", async () => {
  const t = await newTenant();
  const { ref } = await startPaid(t);
  const unknown = JSON.stringify({ event: "payment.completed", ref: "someone-else-0001", status: "completed", amount: 10, currency: "GHS" });
  assert.equal((await deliver(unknown, fake.sign(unknown, WH_SECRET))).status, 200);
  const other = JSON.stringify({ event: "disbursement.completed", ref, status: "completed", amount: 10, currency: "GHS" });
  assert.equal((await deliver(other, fake.sign(other, WH_SECRET))).status, 200);
  assert.equal((await tenantDoc(t.tenantId)).plan, "free");
});

// ─── webhook: fulfilment ───────────────────────────────────────────────────

test("payment.completed grants Pro for the term, issues a receipt, and logs a PlanChange", async () => {
  const t = await newTenant();
  const { payment, ref } = await startPaid(t, { term: "3m" });
  const { raw, signature } = fake.webhook(ref);
  const res = await deliver(raw, signature);
  assert.equal(res.status, 200);
  assert.equal(res.body.applied, true);

  const tenant = await tenantDoc(t.tenantId);
  assert.equal(tenant.plan, "pro");
  const { addMonths } = require("../src/services/billing.service");
  const expected = addMonths(new Date(), 3).getTime();
  assert.ok(Math.abs(tenant.planExpiresAt.getTime() - expected) < 60 * 1000, "expiry ≈ now + 3 months");

  const p = await paymentDoc(payment._id);
  assert.equal(p.status, "completed");
  assert.match(p.receiptNo, /^CF-\d{4}-\d{6}$/);
  assert.ok(p.appliedAt);

  const PlanChange = require("../src/models/PlanChange");
  const change = await PlanChange.findOne({ paymentId: payment._id });
  assert.equal(change.source, "payment");
  assert.equal(change.to.plan, "pro");

  const list = await request(app).get("/api/v1/billing/payments").set("Authorization", `Bearer ${t.token}`);
  assert.equal(list.body.data.payments[0].receiptNo, p.receiptNo);
});

test("duplicate and CONCURRENT webhook deliveries extend the plan exactly once", async () => {
  const t = await newTenant();
  const { payment, ref } = await startPaid(t);
  const { raw, signature } = fake.webhook(ref);
  await Promise.all(Array.from({ length: 6 }, () => deliver(raw, signature)));
  await deliver(raw, signature);

  const PlanChange = require("../src/models/PlanChange");
  assert.equal(await PlanChange.countDocuments({ paymentId: payment._id }), 1);
  const tenant = await tenantDoc(t.tenantId);
  const { addMonths } = require("../src/services/billing.service");
  assert.ok(Math.abs(tenant.planExpiresAt.getTime() - addMonths(new Date(), 1).getTime()) < 60 * 1000, "only one month added");
});

test("a term stacks onto a still-running one; a lapsed one restarts from now", async () => {
  const running = await newTenant({ plan: "pro", planExpiresAt: new Date(Date.now() + 10 * DAY) });
  const before = (await tenantDoc(running.tenantId)).planExpiresAt;
  const a = await startPaid(running);
  await deliver(...Object.values(fake.webhook(a.ref)));
  const { addMonths } = require("../src/services/billing.service");
  assert.equal((await tenantDoc(running.tenantId)).planExpiresAt.getTime(), addMonths(before, 1).getTime());

  const lapsed = await newTenant({ plan: "pro", planExpiresAt: new Date(Date.now() - 2 * DAY) }); // inside grace
  const b = await startPaid(lapsed);
  await deliver(...Object.values(fake.webhook(b.ref)));
  const exp = (await tenantDoc(lapsed.tenantId)).planExpiresAt.getTime();
  assert.ok(Math.abs(exp - addMonths(new Date(), 1).getTime()) < 60 * 1000, "starts from now, not from the old expiry");
});

test("amount or currency mismatch is NOT applied — flagged needs_review", async () => {
  const t = await newTenant();
  const { payment, ref } = await startPaid(t);
  const wrongAmount = fake.webhook(ref, { amount: 1 });
  assert.equal((await deliver(wrongAmount.raw, wrongAmount.signature)).status, 200);
  assert.equal((await tenantDoc(t.tenantId)).plan, "free");
  assert.equal((await paymentDoc(payment._id)).status, "needs_review");

  const t2 = await newTenant();
  const s2 = await startPaid(t2);
  const wrongCur = fake.webhook(s2.ref, { currency: "USD" });
  await deliver(wrongCur.raw, wrongCur.signature);
  assert.equal((await tenantDoc(t2.tenantId)).plan, "free");
});

test("@bevingh/money boundary: a numeric-string amount still matches; missing or junk amounts park in needs_review without throwing", async () => {
  const billing = require("../src/services/billing.service");

  const t = await newTenant();
  const { payment } = await startPaid(t);
  const r = await billing.handleOutcome(await paymentDoc(payment._id), { status: "completed", amount: "10.00", currency: "GHS" });
  assert.equal(r.applied, true, "\"10.00\" is GHS 10.00 = 1000 pesewas");

  for (const amount of [undefined, null, "", "10abc", "NaN", {}]) {
    const tn = await newTenant();
    const s = await startPaid(tn);
    const out = await billing.handleOutcome(await paymentDoc(s.payment._id), { status: "completed", amount, currency: "GHS" });
    assert.equal(out.mismatch, true, `amount ${JSON.stringify(amount)} must not match`);
    const doc = await paymentDoc(s.payment._id);
    assert.equal(doc.status, "needs_review");
    assert.match(doc.note, /expected 10\.00 GHS/, "expected amount shown as a 2-dp GHS string");
    assert.equal((await tenantDoc(tn.tenantId)).plan, "free");
  }
});

test("@bevingh/money boundary: a corrupted (non-integer) stored amount is refused before Conduit is called", async () => {
  const t = await newTenant();
  const Payment = require("../src/models/Payment");
  const idem = key();
  // Seed a pending row with a fractional amount straight into the collection (the schema would refuse it).
  const seeded = await Payment.collection.insertOne({
    tenantId: new mongoose.Types.ObjectId(t.tenantId), kind: "pro_term", term: "1m", amountPesewas: 999.5, currency: "GHS",
    method: "momo", status: "initiated", idempotencyKey: idem, conduitRef: null, createdAt: new Date(), updatedAt: new Date(),
  });
  const before = fake.requests.length;
  const res = await checkout(t, {}, idem);
  assert.ok(res.status >= 400, `expected a refusal, got ${res.status}`);
  assert.equal(fake.requests.length, before, "no charge was sent to Conduit");
  await Payment.deleteOne({ _id: seeded.insertedId });
});

test("payment.failed marks it failed; a late 'failed' can't undo a completed payment", async () => {
  const t = await newTenant();
  const { payment, ref } = await startPaid(t);
  const failed = fake.webhook(ref, { event: "payment.failed" });
  await deliver(failed.raw, failed.signature);
  assert.equal((await paymentDoc(payment._id)).status, "failed");

  const t2 = await newTenant();
  const s2 = await startPaid(t2);
  const ok = fake.webhook(s2.ref);
  await deliver(ok.raw, ok.signature);
  const late = fake.webhook(s2.ref, { event: "payment.failed" });
  await deliver(late.raw, late.signature);
  assert.equal((await paymentDoc(s2.payment._id)).status, "completed");
  assert.equal((await tenantDoc(t2.tenantId)).plan, "pro");
});

test("out-of-order: 'completed' after 'failed' still wins when the amount matches (money was received)", async () => {
  const t = await newTenant();
  const { payment, ref } = await startPaid(t);
  const failed = fake.webhook(ref, { event: "payment.failed" });
  await deliver(failed.raw, failed.signature);
  const ok = fake.webhook(ref);
  await deliver(ok.raw, ok.signature);
  assert.equal((await paymentDoc(payment._id)).status, "completed");
  assert.equal((await tenantDoc(t.tenantId)).plan, "pro");
});

test("crash recovery: a stale claim with the plan already extended finishes without a second extension", async () => {
  const t = await newTenant();
  const { payment, ref } = await startPaid(t);
  const wh = fake.webhook(ref);
  await deliver(wh.raw, wh.signature);
  const afterFirst = (await tenantDoc(t.tenantId)).planExpiresAt.getTime();

  // Simulate a crash between "plan extended" and "marked applied".
  const Payment = require("../src/models/Payment");
  await Payment.findByIdAndUpdate(payment._id, { appliedAt: null, receiptNo: null, applyClaimedAt: new Date(Date.now() - 5 * 60 * 1000) });
  const { applyPayment } = require("../src/services/billing.service");
  const r = await applyPayment(payment._id);
  assert.equal(r.applied, true);
  assert.ok(r.payment.appliedAt && r.payment.receiptNo);
  assert.equal((await tenantDoc(t.tenantId)).planExpiresAt.getTime(), afterFirst, "no double extension");
});

// ─── refresh (webhook late) ────────────────────────────────────────────────

test("refresh polls Conduit and applies a completed payment when the webhook never arrived", async () => {
  const t = await newTenant();
  const { payment, ref } = await startPaid(t);
  let res = await request(app).post(`/api/v1/billing/payments/${payment._id}/refresh`).set("Authorization", `Bearer ${t.token}`);
  assert.equal(res.body.data.payment.status, "processing", "still pending at the provider");

  fake.setOutcome(ref, "completed");
  res = await request(app).post(`/api/v1/billing/payments/${payment._id}/refresh`).set("Authorization", `Bearer ${t.token}`);
  assert.equal(res.status, 200);
  assert.equal(res.body.data.payment.status, "completed");
  assert.equal((await tenantDoc(t.tenantId)).plan, "pro");

  // …and a webhook arriving afterwards does nothing more.
  const wh = fake.webhook(ref);
  await deliver(wh.raw, wh.signature);
  const PlanChange = require("../src/models/PlanChange");
  assert.equal(await PlanChange.countDocuments({ paymentId: payment._id }), 1);
});

// ─── admin visibility ──────────────────────────────────────────────────────

test("admin billing view includes the tenant's payments alongside plan changes", async () => {
  const t = await newTenant();
  const { ref } = await startPaid(t);
  const wh = fake.webhook(ref);
  await deliver(wh.raw, wh.signature);
  const res = await request(app).get(`/api/v1/admin/tenants/${t.tenantId}/billing`).set({ "x-admin-token": "test-admin-token-0123456789" });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.payments.length, 1);
  assert.equal(res.body.data.payments[0].status, "completed");
  assert.equal(res.body.data.planChanges[0].source, "payment");
});
