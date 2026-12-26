/**
 * Part C step 3: verification email + link, resend, proof by reset/invite, the soft gate
 * (EMAIL_VERIFICATION_GATE) and the 7-day displacement rule. A fake email microservice captures mail.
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

const TEST_PORT = 58792;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-emailverify-AAAA";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-emailverify-BBBB"; // deliberately different
process.env.JWT_ACCESS_EXPIRES = "15m";
process.env.JWT_REFRESH_EXPIRES = "7d";
process.env.APP_URL = `http://localhost:${TEST_PORT}`;
process.env.APP_NAME = "ChatFlow";
process.env.EMAIL_SERVICE_URL = "http://127.0.0.1:1"; // replaced in before() by a capturing fake
process.env.EMAIL_API_KEY = "test";
process.env.TRUST_PROXY = "loopback";
process.env.RATE_LIMIT_AUTH_WINDOW_MS = "60000";
process.env.RATE_LIMIT_AUTH_MAX = "1000";
process.env.RATE_LIMIT_GENERAL_WINDOW_MS = "60000";
process.env.RATE_LIMIT_GENERAL_MAX = "1000";
process.env.SUPER_ADMIN_TOKEN = "test-admin-token-0123456789";

let mongod, app, request, mongoose, Client, mailSrv;
const mails = [];

test.before(async () => {
  mailSrv = require("node:http").createServer((req, res) => {
    let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => { mails.push(JSON.parse(b)); res.setHeader("content-type", "application/json"); res.end('{"messageId":"x"}'); });
  });
  await new Promise((r) => mailSrv.listen(0, "127.0.0.1", r));
  process.env.EMAIL_SERVICE_URL = `http://127.0.0.1:${mailSrv.address().port}`;
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_emailverify_test");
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
  mailSrv.close();
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
  setImmediate(() => process.exit(0));
});

const Tenant = () => require("../src/models/Tenant");
const Agent = () => require("../src/models/Agent");
const jwtUtil = () => require("../src/utils/jwt");



const PW = "correcthorse1";
const api = (m, p) => request(app)[m](`/api/v1${p}`);
const waitMail = async (to, subject) => {
  for (let i = 0; i < 60; i++) {
    const m = [...mails].reverse().find((x) => x.to === to && (!subject || x.subject === subject));
    if (m) return m;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`no mail to ${to}`);
};
const tokenFrom = (mail) => /verify-email\?token=([a-f0-9]{64})/.exec(mail.text)[1];
const signup = async (email, name = "Ama") => {
  const r = await api("post", "/auth/register").send({ name, email, password: PW });
  return r;
};
const verifyLink = (t) => api("get", `/auth/verify-email?token=${t}`);

test("signup sends the confirmation mail with exact wording and a 48 h single-use link", async () => {
  const r = await signup("verify.me@example.test", "Ama");
  assert.equal(r.status, 201);
  assert.equal(r.body.data.tenant.emailVerified, false);
  assert.equal(r.body.data.tenant.emailVerifyTokenHash, undefined);
  const m = await waitMail("verify.me@example.test", "Confirm your email for ChatFlow");
  assert.match(m.text, /^Hi Ama, welcome to ChatFlow\. Please confirm this is your email address so you can invite teammates, manage billing and receive chat notifications\./);
  assert.match(m.text, /Confirm my email: https:\/\/chatflow\.helplygh\.online\/api\/v1\/auth\/verify-email\?token=[a-f0-9]{64}/);
  assert.match(m.text, /This link works for 48 hours\./);
  assert.match(m.text, /The ChatFlow team$/);
  assert.match(m.html, /Confirm my email/);
  const token = tokenFrom(m);

  const row = await Tenant().findById(r.body.data.tenant._id).select("+emailVerifyTokenHash +emailVerifyExpires");
  assert.notEqual(row.emailVerifyTokenHash, token, "only a hash is stored");
  assert.equal(row.emailVerifyTokenHash, require("../src/services/emailVerification.service").sha256(token));
  const ttl = row.emailVerifyExpires.getTime() - Date.now();
  assert.ok(ttl > 47.9 * 3600e3 && ttl <= 48 * 3600e3);

  const ok = await verifyLink(token);
  assert.equal(ok.status, 200);
  assert.match(ok.headers["content-type"], /text\/html/);
  assert.match(ok.text, /Email confirmed/);
  const after = await Tenant().findById(row._id);
  assert.equal(after.emailVerified, true);
  assert.ok(after.emailVerifiedAt);
  assert.equal((await Agent().findOne({ tenantId: row._id, role: "owner" })).emailVerified, true);
  assert.equal((await verifyLink(token)).status, 400, "single use");
});

test("expired, malformed and unknown tokens are refused", async () => {
  const r = await signup("expire.me@example.test");
  const t = tokenFrom(await waitMail("expire.me@example.test", "Confirm your email for ChatFlow"));
  await Tenant().updateOne({ _id: r.body.data.tenant._id }, { $set: { emailVerifyExpires: new Date(Date.now() - 1000) } });
  assert.equal((await verifyLink(t)).status, 400);
  assert.equal((await verifyLink("nope")).status, 400);
  assert.equal((await verifyLink("a".repeat(64))).status, 400);
  assert.equal((await api("get", "/auth/verify-email")).status, 400);
  assert.equal((await Tenant().findById(r.body.data.tenant._id)).emailVerified, false);
});

test("resend: needs sign-in, 60 s cooldown, new link replaces the old, no-op once verified", async () => {
  assert.equal((await api("post", "/auth/resend-verification")).status, 401);
  const r = await signup("resend.me@example.test");
  const auth = { Authorization: `Bearer ${r.body.data.accessToken}` };
  const first = tokenFrom(await waitMail("resend.me@example.test", "Confirm your email for ChatFlow"));
  const cool = await api("post", "/auth/resend-verification").set(auth);
  assert.equal(cool.status, 429);
  assert.ok(cool.headers["retry-after"]);
  await Tenant().updateOne({ _id: r.body.data.tenant._id }, { $set: { emailVerifySentAt: new Date(Date.now() - 61e3) } });
  mails.length = 0;
  assert.equal((await api("post", "/auth/resend-verification").set(auth)).status, 200);
  const second = tokenFrom(await waitMail("resend.me@example.test", "Confirm your email for ChatFlow"));
  assert.notEqual(first, second);
  assert.equal((await verifyLink(first)).status, 400, "old link is dead");
  assert.equal((await verifyLink(second)).status, 200);
  const done = await api("post", "/auth/resend-verification").set(auth);
  assert.equal(done.status, 200);
  assert.equal(done.body.data.emailVerified, true);
});

test("a completed password reset and an accepted invite both count as proof", async () => {
  const r = await signup("proof.owner@example.test");
  await api("post", "/auth/forgot-password").send({ email: "proof.owner@example.test" });
  const tok = (await Tenant().findById(r.body.data.tenant._id).select("+passwordResetToken")).passwordResetToken;
  assert.equal((await api("post", "/auth/reset-password").send({ token: tok, password: "brandNewPass9" })).status, 200);
  assert.equal((await Tenant().findById(r.body.data.tenant._id)).emailVerified, true);
  assert.equal((await Agent().findOne({ tenantId: r.body.data.tenant._id, role: "owner" })).emailVerified, true);

  const auth = { Authorization: `Bearer ${r.body.data.accessToken}` };
  const login = await api("post", "/auth/login").send({ email: "proof.owner@example.test", password: "brandNewPass9" });
  const a2 = { Authorization: `Bearer ${login.body.data.accessToken}` };
  assert.ok(auth);
  await api("post", "/agents/invite").set(a2).send({ name: "Kofi", email: "proof.agent@example.test" });
  const inv = await Agent().findOne({ email: "proof.agent@example.test" }).select("+inviteToken");
  assert.equal(inv.emailVerified, false);
  assert.equal((await api("post", "/agents/accept-invite").send({ token: inv.inviteToken, password: PW })).status, 200);
  assert.equal((await Agent().findById(inv._id)).emailVerified, true);
});

test("soft gate OFF (default): unverified owners invite and the flag changes nothing", async () => {
  delete process.env.EMAIL_VERIFICATION_GATE;
  const r = await signup("gate.off@example.test");
  const inv = await api("post", "/agents/invite").set({ Authorization: `Bearer ${r.body.data.accessToken}` }).send({ name: "A", email: "gate.off.agent@example.test" });
  assert.equal(inv.status, 201);
  const svc = require("../src/services/emailVerification.service");
  assert.equal(await svc.notificationsAllowed(r.body.data.tenant._id), true);
});

test("soft gate ON: unverified cannot invite, buy or send notification mail; login still works; verifying lifts it", async () => {
  process.env.EMAIL_VERIFICATION_GATE = "true";
  try {
    const r = await signup("gate.on@example.test");
    const auth = { Authorization: `Bearer ${r.body.data.accessToken}` };
    const inv = await api("post", "/agents/invite").set(auth).send({ name: "A", email: "gate.on.agent@example.test" });
    assert.equal(inv.status, 403);
    assert.equal(inv.body.code, "EMAIL_NOT_VERIFIED");
    assert.match(inv.body.message, /confirm your email/i);
    const pay = await api("post", "/billing/checkout").set({ ...auth, "Idempotency-Key": "abcdefgh12" }).send({ term: "1m", method: "card" });
    assert.equal(pay.status, 403);
    assert.equal(pay.body.code, "EMAIL_NOT_VERIFIED");
    const credits = await api("post", "/billing/ai-credits/checkout").set({ ...auth, "Idempotency-Key": "abcdefgh12" }).send({ packId: "x", method: "card" });
    assert.equal(credits.status, 403);
    assert.equal((await api("post", "/auth/login").send({ email: "gate.on@example.test", password: PW })).status, 200, "login is never blocked");
    assert.equal((await api("get", "/agents").set(auth)).status, 200, "other routes unaffected");
    const svc = require("../src/services/emailVerification.service");
    assert.equal(await svc.notificationsAllowed(r.body.data.tenant._id), false);

    await verifyLink(tokenFrom(await waitMail("gate.on@example.test", "Confirm your email for ChatFlow")));
    assert.equal(await svc.notificationsAllowed(r.body.data.tenant._id), true);
    assert.equal((await api("post", "/agents/invite").set(auth).send({ name: "A", email: "gate.on.agent@example.test" })).status, 201);
  } finally {
    delete process.env.EMAIL_VERIFICATION_GATE;
  }
});

const backdate = (id, days) => Tenant().collection.updateOne({ _id: new (require("mongoose").Types.ObjectId)(String(id)) }, { $set: { createdAt: new Date(Date.now() - days * 86400e3) } });

test("displacement: stale unverified holder is replaced only after the new signer confirms the mailbox", async () => {
  const old = await signup("takeover.me@example.test", "Squatter");
  await backdate(old.body.data.tenant._id, 8);
  mails.length = 0;
  const neu = await api("post", "/auth/register").send({ name: "Real Owner", email: "Takeover.Me@example.test", password: "realOwnerPw1" });
  assert.equal(neu.status, 202);
  assert.equal(neu.body.data.confirmationRequired, true);
  const holder = await Tenant().findById(old.body.data.tenant._id);
  assert.equal(holder.isActive, true, "nothing changes before confirmation");

  const link = tokenFrom(await waitMail("takeover.me@example.test", "Confirm your email for ChatFlow"));
  assert.equal((await verifyLink(link)).status, 200);
  const gone = await Tenant().findById(old.body.data.tenant._id);
  assert.equal(gone.isActive, false);
  assert.equal(gone.emailKey, undefined);
  assert.equal(gone.displacedFromEmail, "takeover.me@example.test");
  assert.equal((await api("post", "/auth/login").send({ email: "takeover.me@example.test", password: PW })).status, 401, "old password no longer works");
  const ok = await api("post", "/auth/login").send({ email: "takeover.me@example.test", password: "realOwnerPw1" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.user.emailVerified, true);
  assert.equal(ok.body.data.user.name, "Real Owner");
  assert.equal((await verifyLink(link)).status, 400, "single use");
});

test("displacement is re-checked at confirmation: a holder who logs in meanwhile keeps the address", async () => {
  const old = await signup("late.login@example.test");
  await backdate(old.body.data.tenant._id, 8);
  mails.length = 0;
  assert.equal((await api("post", "/auth/register").send({ name: "Other", email: "late.login@example.test", password: PW })).status, 202);
  assert.equal((await api("post", "/auth/login").send({ email: "late.login@example.test", password: PW })).status, 200);
  const r = await verifyLink(tokenFrom(await waitMail("late.login@example.test", "Confirm your email for ChatFlow")));
  assert.equal(r.status, 409);
  assert.equal((await Tenant().findById(old.body.data.tenant._id)).isActive, true);
  assert.equal(await Tenant().countDocuments({ name: "Other" }), 0);
});

test("displacement never applies to: verified, fresh, recently active, or accounts with data", async () => {
  const dup = (e) => api("post", "/auth/register").send({ name: "N", email: e, password: PW });

  const fresh = await signup("fresh.holder@example.test");
  assert.equal((await dup("fresh.holder@example.test")).status, 400, "younger than 7 days");

  const ver = await signup("verified.holder@example.test");
  await Tenant().updateOne({ _id: ver.body.data.tenant._id }, { $set: { emailVerified: true } });
  await backdate(ver.body.data.tenant._id, 30);
  assert.equal((await dup("verified.holder@example.test")).status, 400);

  const active = await signup("active.holder@example.test");
  await backdate(active.body.data.tenant._id, 30);
  await Tenant().updateOne({ _id: active.body.data.tenant._id }, { $set: { lastLoginAt: new Date() } });
  assert.equal((await dup("active.holder@example.test")).status, 400, "logged in this week");

  const built = await signup("built.holder@example.test");
  await backdate(built.body.data.tenant._id, 30);
  await mongoose.connection.collection("properties").insertOne({ tenantId: new mongoose.Types.ObjectId(built.body.data.tenant._id), name: "Site" });
  assert.equal((await dup("built.holder@example.test")).status, 400, "has a property");

  const pro = await signup("pro.holder@example.test");
  await backdate(pro.body.data.tenant._id, 30);
  await Tenant().updateOne({ _id: pro.body.data.tenant._id }, { $set: { plan: "pro" } });
  assert.equal((await dup("pro.holder@example.test")).status, 400, "paid plan");
  assert.ok(fresh);
});
