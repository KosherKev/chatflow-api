/**
 * Scheduled billing jobs (Pass 3 / Phase 3.3): payment reconcile + expiry /
 * reminders, triggered over HTTP by cron-job.org. Fake Conduit + an email spy.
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

const TEST_PORT = 58740;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-jobs";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-jobs";
process.env.JWT_ACCESS_EXPIRES = "15m";
process.env.JWT_REFRESH_EXPIRES = "7d";
process.env.APP_URL = `http://localhost:${TEST_PORT}`;
process.env.APP_NAME = "ChatFlow";
process.env.SUPER_ADMIN_TOKEN = "test-admin-token-0123456789";
process.env.CRON_SECRET = "test-cron-secret-0123456789";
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
const CRON = { "x-cron-secret": "test-cron-secret-0123456789" };
const DAY = 24 * 60 * 60 * 1000;
const MIN = 60 * 1000;

let mongod, app, request, mongoose, fake, keyN = 0;

test.before(async () => {
  fake = createFakeConduit({ apiKey: API_KEY, webhookSecret: WH_SECRET });
  process.env.CONDUIT_BASE_URL = await fake.start();
  process.env.CONDUIT_API_KEY = API_KEY;
  process.env.CONDUIT_WEBHOOK_SECRET = WH_SECRET;
  process.env.BILLING_PRICES_PESEWAS = JSON.stringify({ "1m": 1000, "3m": 2700, "12m": 9900 });
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_jobs_test");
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
const key = () => `jobs-key-${Date.now()}-${++keyN}`;
const startPayment = async (t) => {
  const res = await request(app).post("/api/v1/billing/checkout").set("Authorization", `Bearer ${t.token}`).set("Idempotency-Key", key())
    .send({ term: "1m", method: "momo", phone: "0241234567", network: "MTN" });
  assert.equal(res.status, 201, res.text);
  const doc = await require("../src/models/Payment").findById(res.body.data.payment._id);
  return { id: doc._id, ref: doc.conduitRef };
};
const Payment = () => require("../src/models/Payment");
const Tenant = () => require("../src/models/Tenant");
// createdAt is immutable through Mongoose; go to the raw collection to backdate a row.
const age = (id, ms) => Payment().collection.updateOne({ _id: id }, { $set: { createdAt: new Date(Date.now() - ms) } });
const jobs = () => require("../src/services/billingJobs.service");
// Only reconcile the payments this test created (other tests' rows are pending too).
const reconcileOnly = async (ids, opts = {}) => {
  await Payment().updateMany({ _id: { $nin: ids }, status: { $in: ["initiated", "otp_required", "processing"] } }, { $set: { status: "failed" } });
  return jobs().reconcilePayments(opts);
};

// ─── endpoints: auth ───────────────────────────────────────────────────────

test("internal endpoints fail closed: 503 unset, 401 missing/wrong, tenant/admin credentials don't work, GET isn't a route", async () => {
  const t = await newTenant();
  for (const p of ["reconcile", "expire"]) {
    const url = `/api/v1/cron/billing/${p}`;
    assert.equal((await request(app).post(url)).status, 401);
    assert.equal((await request(app).post(url).set({ "x-cron-secret": "wrong-secret-wrong-secret" })).status, 401);
    assert.equal((await request(app).post(url).set("Authorization", `Bearer ${t.token}`)).status, 401);
    assert.equal((await request(app).post(url).set({ "x-admin-token": "test-admin-token-0123456789" })).status, 401);
    assert.equal((await request(app).get(url).set(CRON)).status, 404);
    assert.equal((await request(app).post(url).set(CRON)).status, 200);
  }
  const saved = process.env.CRON_SECRET;
  delete process.env.CRON_SECRET;
  assert.equal((await request(app).post("/api/v1/cron/billing/expire").set(CRON)).status, 503);
  process.env.CRON_SECRET = saved;
});

// ─── reconcile ─────────────────────────────────────────────────────────────

test("reconcile completes a payment whose webhook never arrived (polling Conduit) and grants Pro", async () => {
  const t = await newTenant();
  const p = await startPayment(t);
  await age(p.id, 5 * MIN);
  fake.setOutcome(p.ref, "completed");
  const s = await reconcileOnly([p.id]);
  assert.equal(s.completed, 1);
  assert.equal((await Payment().findById(p.id)).status, "completed");
  assert.equal((await Tenant().findById(t.tenantId)).plan, "pro");
  // second run: nothing pending, no double grant
  const PlanChange = require("../src/models/PlanChange");
  await reconcileOnly([p.id]);
  assert.equal(await PlanChange.countDocuments({ paymentId: p.id }), 1);
});

test("reconcile: failed at provider → failed; still processing → untouched; too-young payments are skipped", async () => {
  const a = await newTenant(); const b = await newTenant(); const c = await newTenant();
  const pa = await startPayment(a), pb = await startPayment(b), pc = await startPayment(c);
  for (const p of [pa, pb]) await age(p.id, 5 * MIN);
  fake.setOutcome(pa.ref, "failed");
  const s = await reconcileOnly([pa.id, pb.id, pc.id]);
  assert.equal(s.failed, 1);
  assert.equal(s.stillPending, 1);
  assert.equal((await Payment().findById(pa.id)).status, "failed");
  assert.equal((await Payment().findById(pb.id)).status, "processing");
  assert.equal((await Payment().findById(pc.id)).status, "processing", "younger than a minute: left to the user's own flow");
  assert.equal(s.checked, 2);
});

test("reconcile: abandoned rows expire — unsent after 30 min, unconfirmed after 24 h — and a late completion still applies", async () => {
  const t = await newTenant();
  const unsent = await Payment().create({
    tenantId: t.tenantId, term: "1m", amountPesewas: 1000, currency: "GHS", method: "momo", idempotencyKey: key(), status: "initiated",
  });
  await age(unsent._id, 45 * MIN);
  const t2 = await newTenant();
  const stuck = await startPayment(t2);
  await age(stuck.id, 25 * 60 * MIN);
  const s = await reconcileOnly([unsent._id, stuck.id]);
  assert.equal(s.expired, 2);
  assert.equal((await Payment().findById(unsent._id)).status, "expired");
  assert.equal((await Payment().findById(stuck.id)).status, "expired");
  assert.equal((await Tenant().findById(t2.tenantId)).plan, "free");

  // The provider finally confirms: expired is not final.
  const wh = fake.webhook(stuck.ref);
  const res = await request(app).post("/api/v1/webhooks/conduit").set("Content-Type", "application/json").set("X-Conduit-Signature", wh.signature).send(wh.raw);
  assert.equal(res.status, 200);
  assert.equal((await Payment().findById(stuck.id)).status, "completed");
  assert.equal((await Tenant().findById(t2.tenantId)).plan, "pro");
});

test("reconcile finishes a half-applied entitlement (stale claim, plan not yet extended)", async () => {
  const t = await newTenant();
  const p = await startPayment(t);
  await Payment().findByIdAndUpdate(p.id, { status: "completed", applyClaimedAt: new Date(Date.now() - 10 * MIN), paidAt: new Date() });
  const s = await reconcileOnly([p.id]);
  assert.equal(s.recovered, 1);
  const doc = await Payment().findById(p.id);
  assert.ok(doc.appliedAt && doc.receiptNo);
  assert.equal((await Tenant().findById(t.tenantId)).plan, "pro");
});

test("reconcile honours the batch size and reports what remains; Conduit being down is counted, not fatal", async () => {
  const ts = [await newTenant(), await newTenant(), await newTenant()];
  const ps = [];
  for (const t of ts) { const p = await startPayment(t); await age(p.id, 5 * MIN); ps.push(p); fake.setOutcome(p.ref, "completed"); }
  const ids = ps.map((p) => p.id);
  const s1 = await reconcileOnly(ids, { batch: 2 });
  assert.equal(s1.checked, 2);
  assert.equal(s1.remaining, 1);
  const s2 = await reconcileOnly(ids, { batch: 2 });
  assert.equal(s2.completed, 1, "the remaining one is picked up on the next run");

  const t = await newTenant();
  const p = await startPayment(t); await age(p.id, 5 * MIN);
  fake.setMode("down");
  const s3 = await reconcileOnly([p.id]);
  assert.equal(s3.errors, 1);
  assert.equal((await Payment().findById(p.id)).status, "processing", "unchanged, retried next run");
});

// ─── expiry + reminders ────────────────────────────────────────────────────

const spy = () => { const calls = []; const fn = async (email, name, stage, info) => { calls.push({ email, stage, info }); return { ok: true }; }; fn.calls = calls; return fn; };
const proIn = (ms) => ({ plan: "pro", planExpiresAt: new Date(Date.now() + ms) });

test("expiry: each tenant gets exactly the notice its stage calls for, and only past-grace tenants are downgraded", async () => {
  const far = await newTenant(proIn(20 * DAY));
  const w = await newTenant(proIn(6 * DAY));
  const d = await newTenant(proIn(12 * 60 * MIN));
  const grace = await newTenant(proIn(-1 * DAY));
  const over = await newTenant(proIn(-5 * DAY));
  const free = await newTenant();
  const forever = await newTenant({ plan: "pro", planExpiresAt: null });

  const send = spy();
  const s = await jobs().runExpiry({ sendNotice: send });
  const byEmail = Object.fromEntries(send.calls.map((c) => [c.email, c.stage]));
  assert.equal(byEmail[w.email], "7d");
  assert.equal(byEmail[d.email], "1d");
  assert.equal(byEmail[grace.email], "expired");
  assert.equal(byEmail[over.email], "downgraded");
  for (const t of [far, free, forever]) assert.equal(byEmail[t.email], undefined, "no notice");

  assert.equal(s.downgraded, 1);
  assert.equal((await Tenant().findById(over.tenantId)).plan, "free");
  assert.equal((await Tenant().findById(over.tenantId)).planExpiresAt, null);
  for (const t of [w, d, grace]) assert.equal((await Tenant().findById(t.tenantId)).plan, "pro", "still Pro (inside term/grace)");
  assert.equal((await Tenant().findById(forever.tenantId)).plan, "pro");

  const PlanChange = require("../src/models/PlanChange");
  const change = await PlanChange.findOne({ tenantId: over.tenantId, source: "expiry-job" });
  assert.equal(change.to.plan, "free");
});

test("expiry is idempotent, escalates by stage, and a renewal restarts the reminders", async () => {
  const t = await newTenant(proIn(6 * DAY));
  const send = spy();
  await jobs().runExpiry({ sendNotice: send });
  await jobs().runExpiry({ sendNotice: send });
  assert.equal(send.calls.filter((c) => c.email === t.email).length, 1, "7d notice sent once");

  const later = new Date(Date.now() + 5.5 * DAY); // ~12h before expiry
  await jobs().runExpiry({ sendNotice: send, now: later });
  await jobs().runExpiry({ sendNotice: send, now: later });
  assert.deepEqual(send.calls.filter((c) => c.email === t.email).map((c) => c.stage), ["7d", "1d"]);

  // Renewed: new expiry 6 days out → the 7d notice is due again.
  await Tenant().findByIdAndUpdate(t.tenantId, { planExpiresAt: new Date(Date.now() + 6 * DAY) });
  await jobs().runExpiry({ sendNotice: send });
  assert.deepEqual(send.calls.filter((c) => c.email === t.email).map((c) => c.stage), ["7d", "1d", "7d"]);
});

test("expiry: a job that was down sends only the CURRENT stage, not every missed one", async () => {
  const t = await newTenant(proIn(-1 * DAY));
  const send = spy();
  await jobs().runExpiry({ sendNotice: send });
  assert.deepEqual(send.calls.filter((c) => c.email === t.email).map((c) => c.stage), ["expired"]);
});

test("expiry: a failed email is retried next run (stage not consumed) and the downgrade waits for it", async () => {
  const t = await newTenant(proIn(-5 * DAY));
  const failing = async () => ({ ok: false, error: "smtp down" });
  const s1 = await jobs().runExpiry({ sendNotice: failing });
  assert.equal(s1.emailFailures >= 1, true);
  assert.equal((await Tenant().findById(t.tenantId)).plan, "pro", "tidy-up deferred");

  const send = spy();
  await jobs().runExpiry({ sendNotice: send });
  assert.deepEqual(send.calls.filter((c) => c.email === t.email).map((c) => c.stage), ["downgraded"]);
  assert.equal((await Tenant().findById(t.tenantId)).plan, "free");
});

test("expiry: two overlapping runs send each notice once", async () => {
  const t = await newTenant(proIn(6 * DAY));
  const send = spy();
  await Promise.all([jobs().runExpiry({ sendNotice: send }), jobs().runExpiry({ sendNotice: send })]);
  assert.equal(send.calls.filter((c) => c.email === t.email).length, 1);
});

test("expiry endpoint end-to-end: downgrades a lapsed tenant and reports counts (email service unreachable → retried, not lost)", async () => {
  const t = await newTenant(proIn(-5 * DAY));
  const res = await request(app).post("/api/v1/cron/billing/expire").set(CRON);
  assert.equal(res.status, 200);
  assert.ok(res.body.data.emailFailures >= 1);
  assert.equal((await Tenant().findById(t.tenantId)).plan, "pro", "no email could be sent, so tidy-up waits");
  // enforcement never depended on the job:
  const info = await request(app).get("/api/v1/billing/plans").set("Authorization", `Bearer ${t.token}`);
  assert.equal(info.body.data.current.effectivePlan, "free");
});

test("plan notice email: every stage renders, unknown stage is refused", async () => {
  const { sendPlanNotice } = require("../src/services/email.service");
  for (const stage of ["7d", "1d", "expired", "downgraded"]) {
    const r = await sendPlanNotice("nobody@example.test", "Ama", stage, { expiresAt: new Date(), proEndsAt: new Date() });
    assert.ok("ok" in r); // unreachable email service → ok:false, but rendering must not throw
  }
  assert.equal((await sendPlanNotice("x@example.test", "A", "bogus", {})).ok, false);
});
