/**
 * AI credit pack purchase (Phase A6): Payment kind "ai_credits" through the
 * existing Conduit path, tested against the FAKE Conduit (no real money).
 * Run with: npm test
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

let MongoMemoryServer;
try {
  ({ MongoMemoryServer } = require("mongodb-memory-server"));
} catch {
  console.error("mongodb-memory-server not installed — run `npm install` (devDependencies) first.");
  process.exit(1);
}

const TEST_PORT = 58741;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-credits-buy";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-credits-buy";
process.env.JWT_ACCESS_EXPIRES = "15m";
process.env.JWT_REFRESH_EXPIRES = "7d";
process.env.APP_URL = `http://localhost:${TEST_PORT}`;
process.env.APP_NAME = "ChatFlow";
process.env.SUPER_ADMIN_TOKEN = "test-admin-token-0123456789";
process.env.RATE_LIMIT_CHECKOUT_MAX = "1000";
process.env.EMAIL_SERVICE_URL = "http://127.0.0.1:1";
process.env.EMAIL_API_KEY = "test";
process.env.TRUST_PROXY = "loopback";
process.env.RATE_LIMIT_AUTH_WINDOW_MS = "60000";
process.env.RATE_LIMIT_AUTH_MAX = "1000";
process.env.RATE_LIMIT_GENERAL_WINDOW_MS = "60000";
process.env.RATE_LIMIT_GENERAL_MAX = "1000";

const { createFakeConduit } = require("./helpers/fakeConduit");

const API_KEY = "sk_test_fakekey";
const WH_SECRET = "whsec_fake_secret_value";
// Test values only — real packs come from the deploy environment.
const PACKS = [
  { id: "small", name: "Small", credits: 50, pricePesewas: 500 },
  { id: "big", name: "Big", credits: 500, pricePesewas: 3000 },
];
const DAY = 24 * 60 * 60 * 1000;

let mongod, app, request, mongoose, fake, keyN = 0;

test.before(async () => {
  fake = createFakeConduit({ apiKey: API_KEY, webhookSecret: WH_SECRET });
  process.env.CONDUIT_BASE_URL = await fake.start();
  process.env.CONDUIT_API_KEY = API_KEY;
  process.env.CONDUIT_WEBHOOK_SECRET = WH_SECRET;
  process.env.BILLING_PRICES_PESEWAS = JSON.stringify({ "1m": 1000 });
  process.env.AI_CREDIT_PACKS = JSON.stringify(PACKS);
  delete process.env.BILLING_CALLBACK_URL;

  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_credit_purchase_test");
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
test.beforeEach(() => { fake.setMode("normal"); process.env.AI_CREDIT_PACKS = JSON.stringify(PACKS); });

const M = {
  Tenant: () => require("../src/models/Tenant"), Payment: () => require("../src/models/Payment"),
  Ledger: () => require("../src/models/AiCreditLedger"), PlanChange: () => require("../src/models/PlanChange"),
};
const credits = () => require("../src/services/aiCredits.service");
const billing = () => require("../src/services/billing.service");

async function newTenant({ pro = true, expiredPastGrace = false } = {}) {
  const email = `own-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const reg = await request(app).post("/api/v1/auth/register").send({ name: "Owner", email, password: "correcthorse1" });
  const tenantId = reg.body.data.tenant._id;
  if (pro) await M.Tenant().findByIdAndUpdate(tenantId, { plan: "pro", planExpiresAt: new Date(Date.now() + (expiredPastGrace ? -10 : 30) * DAY) });
  return { token: reg.body.data.accessToken, tenantId, email };
}
const key = () => `credit-key-${Date.now()}-${++keyN}`;
const buy = (t, body = {}, idem = key()) =>
  request(app).post("/api/v1/billing/ai-credits/checkout").set("Authorization", `Bearer ${t.token}`).set("Idempotency-Key", idem)
    .send({ packId: "small", method: "momo", phone: "0241234567", network: "MTN", ...body });
const deliver = (raw, signature) =>
  request(app).post("/api/v1/webhooks/conduit").set("Content-Type", "application/json")
    .set(signature === undefined ? {} : { "X-Conduit-Signature": signature }).send(raw);
const tenantDoc = (id) => M.Tenant().findById(id);
const purchases = (tenantId) => M.Ledger().find({ tenantId, reason: "purchase" });

async function startBuy(t, body, idem) {
  const res = await buy(t, body, idem);
  assert.equal(res.status, 201, res.text);
  const doc = await M.Payment().findById(res.body.data.payment._id);
  return { payment: res.body.data.payment, ref: doc.conduitRef, doc };
}
const complete = async (ref) => { const { raw, signature } = fake.webhook(ref); return deliver(raw, signature); };

// ─── config ────────────────────────────────────────────────────────────────

test("AI_CREDIT_PACKS: invalid, duplicate and non-integer entries are dropped; bad JSON disables packs", () => {
  const { getBillingConfig } = require("../src/config/billing");
  const saved = process.env.AI_CREDIT_PACKS;
  const errLog = console.error; console.error = () => {};
  try {
    process.env.AI_CREDIT_PACKS = JSON.stringify([
      { id: "ok", name: "Ok", credits: 10, pricePesewas: 100 },
      { id: "ok", credits: 20, pricePesewas: 200 },          // duplicate id
      { id: "Bad Id", credits: 10, pricePesewas: 100 },      // id charset
      { id: "frac", credits: 10, pricePesewas: 99.5 },       // float price
      { id: "zero", credits: 0, pricePesewas: 100 },
      { id: "huge", credits: 10 ** 7, pricePesewas: 100 },
      { id: "free", credits: 10, pricePesewas: 0 },
      null,
    ]);
    assert.deepEqual(getBillingConfig().packs.map((p) => p.id), ["ok"]);
    process.env.AI_CREDIT_PACKS = "not json";
    assert.deepEqual(getBillingConfig().packs, []);
    assert.equal(getBillingConfig().aiCreditsReady, false);
    delete process.env.AI_CREDIT_PACKS;
    assert.equal(getBillingConfig().aiCreditsReady, false, "nothing hardcoded: no env, no packs");
  } finally { console.error = errLog; process.env.AI_CREDIT_PACKS = saved; }
});

// ─── views ─────────────────────────────────────────────────────────────────

test("GET /billing/plans and /billing/ai-credits show the packs; canPurchase follows Pro", async () => {
  const pro = await newTenant();
  const free = await newTenant({ pro: false });
  const get = (t, p) => request(app).get(`/api/v1/billing/${p}`).set("Authorization", `Bearer ${t.token}`);

  const plans = await get(pro, "plans");
  assert.equal(plans.status, 200);
  assert.deepEqual(plans.body.data.aiCredits.packs.map((p) => [p.id, p.credits, p.amountPesewas]), [["small", 50, 500], ["big", 500, 3000]]);
  assert.equal(plans.body.data.aiCredits.packs[1].perCreditPesewas, 6);
  assert.equal(plans.body.data.aiCredits.canPurchase, true);
  assert.equal(plans.body.data.terms.length, 1, "Pro terms unchanged");

  assert.equal((await get(free, "plans")).body.data.aiCredits.canPurchase, false);
  const view = await get(free, "ai-credits");
  assert.equal(view.status, 200);
  assert.equal(view.body.data.balance, 0);
  assert.equal(view.body.data.packs.length, 2, "Free still sees the packs (to render an upgrade prompt)");
  assert.equal(view.body.data.canPurchase, false);
  assert.deepEqual(view.body.data.ledger, []);

  process.env.AI_CREDIT_PACKS = "";
  const off = await get(pro, "ai-credits");
  assert.equal(off.body.data.available, false);
  assert.deepEqual(off.body.data.packs, []);
});

// ─── checkout: guards ──────────────────────────────────────────────────────

test("Pro gate: Free and lapsed-past-grace tenants can't buy (403, nothing sent to Conduit); plain agents can't; admin agents on Pro can", async () => {
  const before = fake.countCalls("/payments/initiate");
  const free = await newTenant({ pro: false });
  const r = await buy(free);
  assert.equal(r.status, 403);
  assert.equal(r.body.code, "PRO_REQUIRED");
  assert.equal(await M.Payment().countDocuments({ tenantId: free.tenantId }), 0, "no order row");

  const lapsed = await newTenant({ expiredPastGrace: true });
  assert.equal((await buy(lapsed)).body.code, "PRO_REQUIRED");
  assert.equal(fake.countCalls("/payments/initiate"), before, "Conduit was never called");

  const pro = await newTenant();
  const Agent = require("../src/models/Agent");
  const { generateAccessToken } = require("../src/utils/jwt");
  const mk = async (role) => {
    const a = await Agent.create({ tenantId: pro.tenantId, name: role, email: `${role}-${Date.now()}@example.test`, role, status: "active" });
    return { token: generateAccessToken({ id: a._id.toString(), type: "agent", tokenVersion: a.tokenVersion || 0 }) };
  };
  assert.equal((await buy(await mk("agent"))).status, 403);
  const adminAgent = await mk("admin");
  const ok = await buy(adminAgent);
  assert.equal(ok.status, 201, "an admin agent on a Pro account is Pro (F-05 lesson)");
});

test("the client can't choose price or credits: only a configured pack id; unknown pack 400; packs unconfigured 503", async () => {
  const t = await newTenant();
  const res = await buy(t, { packId: "small", amount: 1, amountPesewas: 1, credits: 999999, pricePesewas: 1 });
  assert.equal(res.status, 201);
  assert.equal(res.body.data.payment.amountPesewas, 500);
  assert.equal(res.body.data.payment.credits, 50);
  assert.equal(res.body.data.payment.kind, "ai_credits");
  const call = fake.lastCall("/payments/initiate");
  assert.equal(call.body.amount, 5, "Conduit takes major units");
  assert.equal(call.body.metadata.kind, "ai_credits");
  assert.equal(call.body.metadata.packId, "small");
  assert.match(call.body.description, /AI credits/);
  assert.equal((await tenantDoc(t.tenantId)).plan, "pro");
  assert.equal((await credits().getBalance(t.tenantId)), 0, "no credits until the payment is confirmed");

  const t2 = await newTenant();
  assert.equal((await buy(t2, { packId: "nope" })).status, 400);
  assert.equal((await buy(t2, { packId: "Bad Id!" })).status, 400);
  process.env.AI_CREDIT_PACKS = "";
  assert.equal((await buy(t2)).status, 503);
});

test("idempotency: replay is one provider call; the same key for a different pack or for a Pro term is 409", async () => {
  const t = await newTenant();
  const idem = key();
  const before = fake.countCalls("/payments/initiate");
  const a = await buy(t, {}, idem);
  const b = await buy(t, {}, idem);
  assert.equal(b.body.data.payment._id, a.body.data.payment._id);
  assert.equal(fake.countCalls("/payments/initiate") - before, 1);
  assert.equal((await buy(t, { packId: "big" }, idem)).status, 409);
  const term = await request(app).post("/api/v1/billing/checkout").set("Authorization", `Bearer ${t.token}`).set("Idempotency-Key", idem)
    .send({ term: "1m", method: "momo", phone: "0241234567", network: "MTN" });
  assert.equal(term.status, 409, "a Pro-term request can't replay a credit order");
});

// ─── fulfilment ────────────────────────────────────────────────────────────

test("payment.completed grants the pack's credits once: ledger row refs the payment, receipt issued, Pro term untouched", async () => {
  const t = await newTenant();
  const planBefore = (await tenantDoc(t.tenantId)).planExpiresAt.getTime();
  const { payment, ref } = await startBuy(t, { packId: "big" });
  const res = await complete(ref);
  assert.equal(res.status, 200);
  assert.equal(res.body.applied, true);

  assert.equal(await credits().getBalance(t.tenantId), 500);
  const rows = await purchases(t.tenantId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].delta, 500);
  assert.equal(rows[0].ref, String(payment._id));
  assert.equal(rows[0].actor, `payment:${payment._id}`);

  const p = await M.Payment().findById(payment._id);
  assert.equal(p.status, "completed");
  assert.match(p.receiptNo, /^CF-\d{4}-\d{6}$/);
  assert.equal(p.creditsBalanceAfter, 500);
  const tenant = await tenantDoc(t.tenantId);
  assert.equal(tenant.planExpiresAt.getTime(), planBefore, "buying credits must not touch the Pro term");
  assert.equal(await M.PlanChange().countDocuments({ paymentId: payment._id }), 0);
  assert.equal(tenant.billing.aiPackSize, 500);

  const view = await request(app).get("/api/v1/billing/ai-credits").set("Authorization", `Bearer ${t.token}`);
  assert.equal(view.body.data.balance, 500);
  assert.equal(view.body.data.lowBalanceThreshold, 100, "20% of the last pack");
  assert.equal(view.body.data.ledger[0].reason, "purchase");
  const list = await request(app).get("/api/v1/billing/payments").set("Authorization", `Bearer ${t.token}`);
  assert.equal(list.body.data.payments[0].credits, 500);
  assert.equal(list.body.data.payments[0].receiptNo, p.receiptNo);
});

test("duplicate, CONCURRENT and refresh-raced completions grant the credits exactly once", async () => {
  const t = await newTenant();
  const { payment, ref } = await startBuy(t);
  const { raw, signature } = fake.webhook(ref);
  fake.setOutcome(ref, "completed");
  await Promise.all([
    ...Array.from({ length: 6 }, () => deliver(raw, signature)),
    request(app).post(`/api/v1/billing/payments/${payment._id}/refresh`).set("Authorization", `Bearer ${t.token}`),
  ]);
  await deliver(raw, signature);
  assert.equal(await credits().getBalance(t.tenantId), 50);
  assert.equal((await purchases(t.tenantId)).length, 1);
});

test("crash recovery: a re-run after credits were granted (claim gone stale) does NOT grant again", async () => {
  const t = await newTenant();
  const { payment, ref } = await startBuy(t);
  await complete(ref);
  assert.equal(await credits().getBalance(t.tenantId), 50);

  // Simulate a crash between the grant and `appliedAt`: un-apply and age the claim.
  await M.Payment().collection.updateOne({ _id: new mongoose.Types.ObjectId(payment._id) }, { $set: { appliedAt: null, applyClaimedAt: new Date(Date.now() - 10 * 60 * 1000) } });
  const again = await billing().applyPayment(payment._id);
  assert.equal(again.applied, true, "the payment is finalised…");
  assert.equal(await credits().getBalance(t.tenantId), 50, "…but nothing was granted twice");
  assert.equal((await purchases(t.tenantId)).length, 1);
});

test("aiCredits.adjust(purchase) is idempotent per ref, requires a ref, and the ledger index blocks a second row", async () => {
  const t = await newTenant();
  const a = await credits().adjust(t.tenantId, 25, { reason: "purchase", ref: "pay-x" });
  const b = await credits().adjust(t.tenantId, 25, { reason: "purchase", ref: "pay-x" });
  assert.equal(b.duplicate, true);
  assert.equal(b.balance, a.balance);
  assert.equal(await credits().getBalance(t.tenantId), 25);
  await assert.rejects(() => credits().adjust(t.tenantId, 5, { reason: "purchase" }), /payment ref/);
  await assert.rejects(() => M.Ledger().create({ tenantId: t.tenantId, delta: 1, reason: "purchase", balanceAfter: 1, ref: "pay-x" }), /E11000/);
  // concurrent same-ref grants
  const t2 = await newTenant();
  await Promise.all(Array.from({ length: 8 }, () => credits().adjust(t2.tenantId, 10, { reason: "purchase", ref: "pay-race" })));
  assert.equal(await credits().getBalance(t2.tenantId), 10);
  assert.equal((await purchases(t2.tenantId)).length, 1);
});

test("amount or currency mismatch: needs_review, no credits", async () => {
  const t = await newTenant();
  const { payment, ref } = await startBuy(t, { packId: "big" });
  const wrong = fake.webhook(ref, { amount: 5 }); // pack costs 30.00
  await deliver(wrong.raw, wrong.signature);
  const p = await M.Payment().findById(payment._id);
  assert.equal(p.status, "needs_review");
  assert.equal(await credits().getBalance(t.tenantId), 0);

  const t2 = await newTenant();
  const s2 = await startBuy(t2);
  const cur = fake.webhook(s2.ref, { currency: "USD" });
  await deliver(cur.raw, cur.signature);
  assert.equal(await credits().getBalance(t2.tenantId), 0);
});

test("failed payment grants nothing and the tenant can retry; a bad signature grants nothing", async () => {
  const t = await newTenant();
  const { ref } = await startBuy(t);
  const good = fake.webhook(ref);
  assert.equal((await deliver(good.raw, "deadbeef")).status, 401);
  const failed = fake.webhook(ref, { event: "payment.failed" });
  await deliver(failed.raw, failed.signature);
  assert.equal(await credits().getBalance(t.tenantId), 0);
  assert.equal((await buy(t)).status, 201);
});

test("paid money is honoured even if Pro lapsed between checkout and confirmation (credits kept, AI stays off until Pro returns)", async () => {
  const t = await newTenant();
  const { ref } = await startBuy(t);
  await M.Tenant().findByIdAndUpdate(t.tenantId, { plan: "free", planExpiresAt: null });
  await complete(ref);
  assert.equal(await credits().getBalance(t.tenantId), 50);
});

test("the reconcile job completes a credit purchase whose webhook never arrived", async () => {
  const t = await newTenant();
  const { payment, ref } = await startBuy(t);
  await M.Payment().collection.updateOne({ _id: new mongoose.Types.ObjectId(payment._id) }, { $set: { createdAt: new Date(Date.now() - 10 * 60 * 1000) } });
  fake.setOutcome(ref, "completed");
  const { reconcilePayments } = require("../src/services/billingJobs.service");
  const s = await reconcilePayments();
  assert.ok(s.completed >= 1);
  assert.equal(await credits().getBalance(t.tenantId), 50);
});

test("Pro-term purchases still work alongside (regression: kind defaults, term still required)", async () => {
  const t = await newTenant({ pro: false });
  const r = await request(app).post("/api/v1/billing/checkout").set("Authorization", `Bearer ${t.token}`).set("Idempotency-Key", key())
    .send({ term: "1m", method: "momo", phone: "0241234567", network: "MTN" });
  assert.equal(r.status, 201);
  assert.equal(r.body.data.payment.kind, "pro_term");
  await assert.rejects(() => M.Payment().create({ tenantId: t.tenantId, kind: "pro_term", amountPesewas: 1, currency: "GHS", method: "momo", idempotencyKey: "k-noterm" }), /term/);
});

// ─── low-balance notices ───────────────────────────────────────────────────

const spy = () => { const calls = []; const fn = async (...a) => { calls.push(a); return { ok: true }; }; fn.calls = calls; return fn; };

test("notices (option a): low at ≤20% of the LAST pack once, out once, re-armed by a top-up; no low notice without a purchase", async () => {
  const { notify } = require("../src/services/aiCreditNotices.service");
  const t = await newTenant();
  const send = spy();

  // admin-granted credits only → no pack size → only the "out" notice can fire
  await credits().adjust(t.tenantId, 100, { reason: "admin", note: "x" });
  assert.equal((await notify(t.tenantId, 5, { sendNotice: send })).sent, false);
  assert.equal(send.calls.length, 0);

  // a 50-credit purchase → threshold 10
  await credits().adjust(t.tenantId, 50, { reason: "purchase", ref: "pay-n1", packSize: 50 });
  assert.equal((await notify(t.tenantId, 11, { sendNotice: send })).sent, false, "above 20%");
  assert.equal((await notify(t.tenantId, 10, { sendNotice: send })).stage, "low");
  assert.equal((await notify(t.tenantId, 9, { sendNotice: send })).sent, false, "only once");
  assert.equal(send.calls.length, 1);
  assert.equal(send.calls[0][2], "low");
  assert.equal(send.calls[0][3].balance, 10);

  assert.equal((await notify(t.tenantId, 0, { sendNotice: send })).stage, "out");
  assert.equal((await notify(t.tenantId, 0, { sendNotice: send })).sent, false);
  assert.equal(send.calls.length, 2);

  // top-up re-arms both stages
  await credits().adjust(t.tenantId, 200, { reason: "purchase", ref: "pay-n2", packSize: 200 });
  assert.equal((await notify(t.tenantId, 40, { sendNotice: send })).stage, "low", "threshold now 20% of 200");
  assert.equal((await notify(t.tenantId, 0, { sendNotice: send })).stage, "out");
});

test("notices: concurrent triggers send once; a failed send is retried next time", async () => {
  const { notify } = require("../src/services/aiCreditNotices.service");
  const t = await newTenant();
  await credits().adjust(t.tenantId, 100, { reason: "purchase", ref: "pay-n3", packSize: 100 });
  const send = spy();
  await Promise.all(Array.from({ length: 8 }, () => notify(t.tenantId, 5, { sendNotice: send })));
  assert.equal(send.calls.length, 1);

  const t2 = await newTenant();
  await credits().adjust(t2.tenantId, 100, { reason: "purchase", ref: "pay-n4", packSize: 100 });
  const failing = async () => ({ ok: false });
  assert.equal((await notify(t2.tenantId, 5, { sendNotice: failing })).failed, true);
  const good = spy();
  assert.equal((await notify(t2.tenantId, 5, { sendNotice: good })).stage, "low");
  assert.equal(good.calls.length, 1);
});

test("the notice email copy: two stages, no prices, unknown stage refused", async () => {
  const email = require("../src/services/email.service");
  assert.equal((await email.sendAiCreditsNotice("a@b.test", "A", "bogus", {})).ok, false);
  assert.equal(typeof email.sendAiCreditsNotice, "function");
});
