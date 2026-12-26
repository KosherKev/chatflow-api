/**
 * Bidirectional Texify <-> ChatFlow federation:
 *  - POST /internal/provision-tenant now accepts a real password
 *  - POST /internal/verify-credentials — Texify's "sign in with ChatFlow"
 *  - POST /internal/agents-for-tenant — org-roster export for mirroring
 *  - POST /internal/texify-link-established — sets Tenant.texifyLinked
 *  - agent invite/role-change/remove push a roster update to Texify once linked
 * Run with: npm test
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const http = require("node:http");

let MongoMemoryServer;
try {
  ({ MongoMemoryServer } = require("mongodb-memory-server"));
} catch {
  console.error("mongodb-memory-server not installed — run `npm install` first.");
  process.exit(1);
}

const TEST_PORT = 58762;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-fed";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-fed";
process.env.JWT_ACCESS_EXPIRES = "15m";
process.env.JWT_REFRESH_EXPIRES = "7d";
process.env.APP_URL = `http://localhost:${TEST_PORT}`;
process.env.APP_NAME = "ChatFlow";
process.env.EMAIL_SERVICE_URL = "http://127.0.0.1:1";
process.env.EMAIL_API_KEY = "test";
process.env.TRUST_PROXY = "loopback";
process.env.INTERNAL_API_SECRET = "internal-secret-for-tests-1234";
process.env.RATE_LIMIT_AUTH_WINDOW_MS = "60000";
process.env.RATE_LIMIT_AUTH_MAX = "1000";
process.env.RATE_LIMIT_GENERAL_WINDOW_MS = "60000";
process.env.RATE_LIMIT_GENERAL_MAX = "1000";

let mongod, app, request, mongoose, Tenant, Agent;
const SECRET = process.env.INTERNAL_API_SECRET;

test.before(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_federation_test");
  ({ app } = require(path.join(__dirname, "..", "server.js")));
  request = require("supertest");
  mongoose = require("mongoose");
  Tenant = require("../src/models/Tenant");
  Agent = require("../src/models/Agent");
  await mongoose.connection.asPromise();
});

test.after(async () => {
  await mongoose.disconnect();
  await mongod.stop();
  setImmediate(() => process.exit(0));
});

const internal = (path_, body) =>
  request(app).post(`/api/v1/internal/${path_}`).set("X-Internal-Secret", SECRET).send(body);

async function ownerSession(email, name, password) {
  const r = await internal("provision-tenant", { email, name, ...(password ? { password } : {}) });
  return r;
}

test("provision-tenant sets a real, usable password when one is supplied", async () => {
  await ownerSession("realpass@x.test", "Real Pass", "correct-horse-1");
  const login = await request(app).post("/api/v1/auth/login").send({ email: "realpass@x.test", password: "correct-horse-1" });
  assert.equal(login.status, 200);
  assert.equal(login.body.data.user.email, "realpass@x.test");
});

test("provision-tenant without a password keeps the old behavior (unguessable random password)", async () => {
  await ownerSession("nopass@x.test", "No Pass");
  const login = await request(app).post("/api/v1/auth/login").send({ email: "nopass@x.test", password: "password123" });
  assert.equal(login.status, 401);
});

test("verify-credentials: rejects a missing/wrong secret and a wrong password, accepts the right one", async () => {
  await ownerSession("verify1@x.test", "Verify One", "the-real-password-1");
  const wrongSecret = await request(app).post("/api/v1/internal/verify-credentials").send({ email: "verify1@x.test", password: "the-real-password-1" });
  assert.equal(wrongSecret.status, 401);

  const wrongPassword = await internal("verify-credentials", { email: "verify1@x.test", password: "guess" });
  assert.equal(wrongPassword.status, 401);
  assert.doesNotMatch(wrongPassword.body.message, /found|exists/i); // never confirms the email exists

  const unknownEmail = await internal("verify-credentials", { email: "nobody@x.test", password: "guess" });
  assert.equal(unknownEmail.status, 401);
  assert.equal(unknownEmail.body.message, wrongPassword.body.message); // identical wording either way

  const ok = await internal("verify-credentials", { email: "verify1@x.test", password: "the-real-password-1" });
  assert.equal(ok.status, 200);
  assert.deepEqual(
    { valid: ok.body.data.valid, role: ok.body.data.role, ownerEmail: ok.body.data.ownerEmail },
    { valid: true, role: "owner", ownerEmail: "verify1@x.test" }
  );
  assert.equal(ok.body.data.password, undefined);
});

test("verify-credentials: an agent's own credentials resolve to the tenant owner's email", async () => {
  await ownerSession("boss2@x.test", "Boss Two", "boss-pass-1");
  const boss = await Tenant.findOne({ email: "boss2@x.test" });
  const agent = await Agent.create({ tenantId: boss._id, name: "Helper", email: "helper2@x.test", role: "agent", status: "active", password: "helper-pass-1" });

  const ok = await internal("verify-credentials", { email: "helper2@x.test", password: "helper-pass-1" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.role, "agent");
  assert.equal(ok.body.data.ownerEmail, "boss2@x.test");

  // A pending (never-accepted) agent has no password yet and must not be
  // treated as a wide-open "any password works" account.
  await Agent.updateOne({ _id: agent._id }, { $set: { status: "pending" } });
  const pendingTry = await internal("verify-credentials", { email: "helper2@x.test", password: "helper-pass-1" });
  assert.equal(pendingTry.status, 401);
});

test("agents-for-tenant: returns the roster only for a real owner email, never for an agent's", async () => {
  await ownerSession("roster1@x.test", "Roster One", "pw-roster-1");
  const owner = await Tenant.findOne({ email: "roster1@x.test" });
  await Agent.create({ tenantId: owner._id, name: "Ama Agent", email: "ama-r@x.test", role: "agent", status: "active" });

  const res = await internal("agents-for-tenant", { email: "roster1@x.test" });
  assert.equal(res.status, 200);
  assert.equal(res.body.data.tenant.email, "roster1@x.test");
  const emails = res.body.data.agents.map((a) => a.email).sort();
  assert.deepEqual(emails, ["ama-r@x.test", "roster1@x.test"].sort());

  const asAgent = await internal("agents-for-tenant", { email: "ama-r@x.test" });
  assert.equal(asAgent.status, 404);
});

test("texify-link-established: sets Tenant.texifyLinked whether called with the owner's or an agent's email", async () => {
  await ownerSession("link1@x.test", "Link One");
  const t1 = await Tenant.findOne({ email: "link1@x.test" });
  assert.equal(t1.texifyLinked, false);
  await internal("texify-link-established", { email: "link1@x.test" });
  assert.equal((await Tenant.findOne({ email: "link1@x.test" })).texifyLinked, true);

  await ownerSession("link2@x.test", "Link Two");
  const owner2 = await Tenant.findOne({ email: "link2@x.test" });
  await Agent.create({ tenantId: owner2._id, name: "A2", email: "a2@x.test", role: "agent", status: "active" });
  await internal("texify-link-established", { email: "a2@x.test" });
  assert.equal((await Tenant.findOne({ email: "link2@x.test" })).texifyLinked, true);
});

test("agent invite/role-change/remove push a roster update to Texify once linked, and never before", async () => {
  const received = [];
  const stub = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      received.push({ path: req.url, secret: req.headers["x-internal-secret"], body: JSON.parse(body || "{}") });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "success", data: {} }));
    });
  });
  await new Promise((resolve) => stub.listen(0, resolve));
  const stubUrl = `http://127.0.0.1:${stub.address().port}`;
  process.env.TEXIFY_API_URL = stubUrl;

  try {
    await ownerSession("sync1@x.test", "Sync One", "sync-pass-1");
    const owner = await Tenant.findOne({ email: "sync1@x.test" });
    const login = await request(app).post("/api/v1/auth/login").send({ email: "sync1@x.test", password: "sync-pass-1" });
    const authHeader = `Bearer ${login.body.data.accessToken}`;

    // Not linked yet — inviting an agent must NOT call Texify.
    await request(app).post("/api/v1/agents/invite").set("Authorization", authHeader).send({ name: "Kofi", email: "kofi-sync@x.test", role: "agent" });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(received.length, 0);

    // Link established, then invite again — this time it should sync.
    await internal("texify-link-established", { email: "sync1@x.test" });
    const invite = await request(app).post("/api/v1/agents/invite").set("Authorization", authHeader).send({ name: "Ama", email: "ama-sync@x.test", role: "agent" });
    const amaId = invite.body.data.agent._id;
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(received.length, 1);
    assert.equal(received[0].path, "/api/v1/internal/chatflow/sync-org");
    assert.equal(received[0].secret, SECRET);
    assert.equal(received[0].body.ownerEmail, "sync1@x.test");
    assert.ok(received[0].body.agents.some((a) => a.email === "ama-sync@x.test"));

    // Role change syncs too.
    await request(app).put(`/api/v1/agents/${amaId}`).set("Authorization", authHeader).send({ role: "admin" });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(received.length, 2);
    assert.equal(received[1].body.agents.find((a) => a.email === "ama-sync@x.test").role, "admin");

    // Accepting an invite (pending -> active) syncs too — found via a live
    // end-to-end run: without this, a just-accepted agent stays invisible to
    // Texify until some unrelated invite/role-change/remove happens, since
    // the roster push filters out non-"active" agents.
    const { generateOnetimeToken } = require("../src/utils/jwt");
    const inviteToken = generateOnetimeToken({ tenantId: owner._id.toString(), email: "kofi-sync@x.test", type: "agent_invite" }, "agent_invite", "24h");
    await request(app).post("/api/v1/agents/accept-invite").send({ token: inviteToken, password: "kofi-password-1" });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(received.length, 3);
    const kofiRow = received[2].body.agents.find((a) => a.email === "kofi-sync@x.test");
    assert.ok(kofiRow, "the newly-active agent is in the pushed roster");
    assert.equal(kofiRow.status, "active");

    // Remove syncs too, and the removed agent is gone from the pushed roster.
    await request(app).delete(`/api/v1/agents/${amaId}`).set("Authorization", authHeader);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(received.length, 4);
    assert.ok(!received[3].body.agents.some((a) => a.email === "ama-sync@x.test"));
  } finally {
    delete process.env.TEXIFY_API_URL;
    stub.close();
  }
});
