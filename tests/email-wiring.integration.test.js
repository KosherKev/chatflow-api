/**
 * Email wiring (Part C step 1): addresses stored under any past rule still log in / reset / are found,
 * the validator no longer rewrites non-Gmail addresses, and agent lookups never guess.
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

const TEST_PORT = 58791;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-emailwire-AAAA";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-emailwire-BBBB"; // deliberately different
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
process.env.SUPER_ADMIN_TOKEN = "test-admin-token-0123456789";

let mongod, app, request, mongoose, Client;

test.before(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_emailwire_test");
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
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
  setImmediate(() => process.exit(0));
});

const Tenant = () => require("../src/models/Tenant");
const Agent = () => require("../src/models/Agent");
const jwtUtil = () => require("../src/utils/jwt");


const PW = "correcthorse1";
const api = (m, p) => request(app)[m](`/api/v1${p}`);
const login = (email, extra = {}) => api("post", "/auth/login").send({ email, password: PW, ...extra });
// Insert straight through the model, as old rows were (bypassing any route normalisation).
const mkTenant = (email) => Tenant().create({ name: "T", email, password: PW });

test("existing stored addresses still log in under every spelling (nobody loses access)", async () => {
  const stored = [
    ["mixed.case@example.test", ["mixed.case@example.test", "MIXED.CASE@EXAMPLE.TEST", " Mixed.Case@Example.test "]],
    ["abcd@gmail.com", ["abcd@gmail.com", "A.B.C.D@Gmail.com", "a.bcd+news@gmail.com", "abcd@googlemail.com"]], // validator-era row
    ["e.f.g@gmail.com", ["e.f.g@gmail.com", "efg@gmail.com", "E.FG+x@gmail.com"]],                            // row with dots (never normalised)
    ["john-smith@yahoo.com", ["john-smith@yahoo.com", "John-Smith@Yahoo.com"]],
    ["pat+work@outlook.com", ["pat+work@outlook.com"]],
  ];
  for (const [s] of stored) await mkTenant(s);
  for (const [s, variants] of stored) for (const v of variants) {
    const r = await login(v);
    assert.equal(r.status, 200, `${v} should log into ${s}: ${r.status} ${JSON.stringify(r.body)}`);
    assert.equal(r.body.data.user.email, s);
  }
});

test("yahoo hyphen address is not rewritten into someone else's mailbox", async () => {
  await mkTenant("john@yahoo.com");
  const reg = await api("post", "/auth/register").send({ name: "J", email: "John-Smith2@Yahoo.com", password: PW });
  assert.equal(reg.status, 201);
  assert.equal(reg.body.data.tenant.email, "john-smith2@yahoo.com");
  const owner = await Agent().findOne({ tenantId: reg.body.data.tenant._id });
  assert.equal(owner.email, "john-smith2@yahoo.com");
  assert.equal((await login("john-smith2@yahoo.com")).status, 200);
  assert.equal((await login("john@yahoo.com", {})).status, 200, "the real john is a different account");
  assert.notEqual((await login("john@yahoo.com")).body.data.user._id, reg.body.data.tenant._id);
});

test("register: Gmail dot/tag/googlemail variants of an existing account are refused; others are not", async () => {
  await mkTenant("dupe.test@gmail.com");
  for (const e of ["dupetest@gmail.com", "d.u.p.e.t.e.s.t+x@googlemail.com", "DUPE.TEST@gmail.com"]) {
    assert.equal((await api("post", "/auth/register").send({ name: "X", email: e, password: PW })).status, 400, e);
  }
  assert.equal((await api("post", "/auth/register").send({ name: "X", email: "dupetest@yahoo.com", password: PW })).status, 201);
  assert.equal((await api("post", "/auth/register").send({ name: "X", email: "dupetest@gmail.org", password: PW })).status, 201);
});

test("forgot-password finds legacy rows and mails the stored address", async () => {
  await mkTenant("rst.one@gmail.com");
  assert.equal((await api("post", "/auth/forgot-password").send({ email: "rstone+a@gmail.com" })).status, 200);
  assert.ok((await Tenant().findOne({ email: "rst.one@gmail.com" }).select("+passwordResetToken")).passwordResetToken);
});

test("admin tenant search finds a Gmail account by any spelling", async () => {
  await mkTenant("adm.in@gmail.com");
  const r = await api("get", "/admin/tenants?email=ADM.IN%2Bq@googlemail.com").set({ "x-admin-token": "test-admin-token-0123456789" });
  assert.equal(r.body.data.tenants.length, 1);
});

test("invite: duplicate check and accept use the same comparison; address stored as typed (lower-cased)", async () => {
  const t = (await api("post", "/auth/register").send({ name: "O", email: "inv.owner@example.test", password: PW })).body.data;
  const auth = { Authorization: `Bearer ${t.accessToken}` };
  const inv = await api("post", "/agents/invite").set(auth).send({ name: "A", email: "New.Agent+1@Gmail.com" });
  assert.equal(inv.status, 201);
  assert.equal(inv.body.data.agent.email, "new.agent+1@gmail.com");
  const dup = await api("post", "/agents/invite").set(auth).send({ name: "A", email: "newagent@gmail.com" });
  assert.equal(dup.status, 400);
  const row = await Agent().findOne({ tenantId: t.tenant._id, email: "new.agent+1@gmail.com" }).select("+inviteToken");
  const acc = await api("post", "/agents/accept-invite").send({ token: row.inviteToken, password: PW });
  assert.equal(acc.status, 200);
  assert.equal((await login("newagent@gmail.com")).status, 200);
});

test("agent shared by two workspaces: login and reset need a tenant hint, never guess", async () => {
  const a = await mkTenant("ws.a@example.test"), b = await mkTenant("ws.b@example.test");
  for (const t of [a, b]) await Agent().create({ tenantId: t._id, name: "Shared", email: "shared@example.test", role: "agent", status: "active", password: PW });
  const amb = await login("shared@example.test");
  assert.equal(amb.status, 400);
  assert.match(amb.body.message, /more than one workspace/);
  const ok = await login("shared@example.test", { tenantId: String(b._id) });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.user.tenantId, String(b._id));
  assert.equal((await api("post", "/auth/forgot-password").send({ email: "shared@example.test" })).status, 400);
  assert.equal((await api("post", "/auth/forgot-password").send({ email: "shared@example.test", tenantId: String(a._id) })).status, 200);
  assert.ok((await Agent().findOne({ tenantId: a._id, email: "shared@example.test" }).select("+passwordResetToken")).passwordResetToken);
});

test("tenant owner's address does not silently shadow an invited agent", async () => {
  const t = await mkTenant("shadow@example.test");
  const other = await mkTenant("other.ws@example.test");
  await Agent().create({ tenantId: other._id, name: "Ag", email: "shadow@example.test", role: "agent", status: "active", password: "agentpass99" });
  const bad = await login("shadow@example.test", {});
  assert.equal(bad.status, 200, "owner password still logs into the owner account");
  const wrong = await api("post", "/auth/login").send({ email: "shadow@example.test", password: "agentpass99" });
  assert.equal(wrong.status, 401);
  assert.match(wrong.body.message, /sign in as an agent/);
  const asAgent = await api("post", "/auth/login").send({ email: "shadow@example.test", password: "agentpass99", loginAs: "agent" });
  assert.equal(asAgent.status, 200);
  assert.equal(asAgent.body.data.userType, "agent");
  assert.ok(t);
});
