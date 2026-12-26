/**
 * Profile picture upload (Pass 4 / A7): PATCH/DELETE /api/v1/agents/me/avatar.
 * Each identity's own picture lives on the document its own profile GET reads
 * from — Tenant.avatar for a tenant owner, Agent.avatar for an agent — never
 * on a third record. Cloudinary is monkey-patched (never hits the network).
 * Run with: npm test
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

let MongoMemoryServer;
try {
  ({ MongoMemoryServer } = require("mongodb-memory-server"));
} catch {
  console.error("mongodb-memory-server not installed — run `npm install` first.");
  process.exit(1);
}

const TEST_PORT = 58741;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-avatar";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-avatar";
process.env.JWT_ACCESS_EXPIRES = "15m";
process.env.JWT_REFRESH_EXPIRES = "7d";
process.env.APP_URL = `http://localhost:${TEST_PORT}`;
process.env.APP_NAME = "ChatFlow";
process.env.EMAIL_SERVICE_URL = "http://127.0.0.1:1";
process.env.EMAIL_API_KEY = "test";
process.env.TRUST_PROXY = "loopback";
process.env.RATE_LIMIT_AUTH_WINDOW_MS = "60000";
process.env.RATE_LIMIT_AUTH_MAX = "1000";
process.env.RATE_LIMIT_GENERAL_WINDOW_MS = "60000";
process.env.RATE_LIMIT_GENERAL_MAX = "1000";
// Real values are never read in tests — cloudinary.service's exported
// functions are monkey-patched below — but cloudinary.config() runs at
// require-time regardless, so give it something so it doesn't warn.
process.env.CLOUDINARY_CLOUD_NAME = "test";
process.env.CLOUDINARY_API_KEY = "test";
process.env.CLOUDINARY_API_SECRET = "test";

let mongod, app, request, mongoose;
let cloudinaryService, generateAccessToken;
let uploads; // recorded fake-Cloudinary calls, reset per test
let deletes;

test.before(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_avatar_test");
  ({ app } = require(path.join(__dirname, "..", "server.js")));
  request = require("supertest");
  mongoose = require("mongoose");
  cloudinaryService = require(path.join(__dirname, "..", "src", "services", "cloudinary.service"));
  ({ generateAccessToken } = require(path.join(__dirname, "..", "src", "utils", "jwt")));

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

test.beforeEach(() => {
  uploads = [];
  deletes = [];
  let counter = 0;
  // Monkey-patch: the controller calls cloudinaryService.uploadToCloudinary(...)
  // (whole-module reference, not destructured), so reassigning these
  // properties here is visible to it — same module instance either way.
  cloudinaryService.uploadToCloudinary = async (buffer, mimetype, tenantId) => {
    counter += 1;
    const rec = { secure_url: `https://cdn.test/avatar-${counter}.jpg`, public_id: `chatflow/${tenantId}/avatar-${counter}` };
    uploads.push({ mimetype, tenantId, ...rec });
    return rec;
  };
  cloudinaryService.deleteFromCloudinary = async (publicId, mimetype) => {
    deletes.push({ publicId, mimetype });
    return { result: "ok" };
  };
});

async function registerTenant() {
  const email = `own-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const reg = await request(app)
    .post("/api/v1/auth/register")
    .send({ name: "Owner", email, password: "correcthorse1" });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  return { token: reg.body.data.accessToken, tenantId: reg.body.data.tenant._id };
}

async function createActiveAgent(tenantId) {
  const Agent = require("../src/models/Agent");
  const agent = await Agent.create({
    tenantId,
    name: "Kofi",
    email: `kofi-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`,
    role: "agent",
    status: "active",
  });
  const token = generateAccessToken({ id: agent._id.toString(), tokenVersion: 0, type: "agent" });
  return { agent, token };
}

const jpegBuffer = () => Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]); // minimal JPEG-ish bytes; only mimetype is checked

const uploadAvatar = (token, buf = jpegBuffer(), filename = "photo.jpg", mimetype = "image/jpeg") =>
  request(app)
    .patch("/api/v1/agents/me/avatar")
    .set("Authorization", `Bearer ${token}`)
    .attach("file", buf, { filename, contentType: mimetype });

test("tenant owner: uploading an avatar updates Tenant.avatar, returned by GET /tenant", async () => {
  const { token } = await registerTenant();
  const res = await uploadAvatar(token);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.avatar, uploads[0].secure_url);

  const me = await request(app).get("/api/v1/tenant").set("Authorization", `Bearer ${token}`);
  assert.equal(me.body.data.tenant.avatar, uploads[0].secure_url);
  assert.equal(me.body.data.tenant.avatarPublicId, undefined, "internal field must never be exposed");
});

test("agent: uploading an avatar updates Agent.avatar, returned by GET /agents/me — the tenant is untouched", async () => {
  const { token: ownerToken, tenantId } = await registerTenant();
  const { agent, token } = await createActiveAgent(tenantId);

  const res = await uploadAvatar(token);
  assert.equal(res.status, 200, JSON.stringify(res.body));

  const me = await request(app).get("/api/v1/agents/me").set("Authorization", `Bearer ${token}`);
  assert.equal(me.body.data.agent.avatar, uploads[0].secure_url);
  assert.equal(me.body.data.agent.avatarPublicId, undefined);

  const owner = await request(app).get("/api/v1/tenant").set("Authorization", `Bearer ${ownerToken}`);
  assert.equal(owner.body.data.tenant.avatar, null, "the owner's own avatar must be unaffected by the agent's upload");
});

test("re-uploading replaces the avatar and deletes the old Cloudinary asset", async () => {
  const { token } = await registerTenant();
  const first = await uploadAvatar(token);
  assert.equal(first.status, 200);
  const firstPublicId = uploads[0].public_id;

  const second = await uploadAvatar(token);
  assert.equal(second.status, 200);
  assert.notEqual(second.body.data.avatar, first.body.data.avatar, "new upload must get a new URL");

  assert.equal(deletes.length, 1, "the replaced asset must be cleaned up exactly once");
  assert.equal(deletes[0].publicId, firstPublicId);
});

test("DELETE removes the avatar and cleans up the Cloudinary asset", async () => {
  const { token } = await registerTenant();
  const up = await uploadAvatar(token);
  const publicId = uploads[0].public_id;

  const del = await request(app).delete("/api/v1/agents/me/avatar").set("Authorization", `Bearer ${token}`);
  assert.equal(del.status, 200, JSON.stringify(del.body));

  assert.equal(deletes.length, 1);
  assert.equal(deletes[0].publicId, publicId);

  const me = await request(app).get("/api/v1/tenant").set("Authorization", `Bearer ${token}`);
  assert.equal(me.body.data.tenant.avatar, null);
});

test("DELETE with no avatar set is a harmless no-op (no Cloudinary call, no error)", async () => {
  const { token } = await registerTenant();
  const del = await request(app).delete("/api/v1/agents/me/avatar").set("Authorization", `Bearer ${token}`);
  assert.equal(del.status, 200);
  assert.equal(deletes.length, 0);
});

test("rejects a non-image file", async () => {
  const { token } = await registerTenant();
  const res = await uploadAvatar(token, Buffer.from("not an image"), "notes.txt", "text/plain");
  assert.equal(res.status, 400);
  assert.equal(res.body.code, "BAD_FILE_TYPE");
  assert.equal(uploads.length, 0, "must never reach Cloudinary for a rejected type");
});

test("rejects an oversized image (over 5 MB)", async () => {
  const { token } = await registerTenant();
  const big = Buffer.alloc(5 * 1024 * 1024 + 1, 1);
  const res = await uploadAvatar(token, big);
  assert.equal(res.status, 413);
  assert.equal(res.body.code, "TOO_LARGE");
  assert.equal(uploads.length, 0);
});

test("requires auth", async () => {
  const res = await request(app).patch("/api/v1/agents/me/avatar").attach("file", jpegBuffer(), "photo.jpg");
  assert.equal(res.status, 401);
});

test("rejects a request with no file", async () => {
  const { token } = await registerTenant();
  const res = await request(app).patch("/api/v1/agents/me/avatar").set("Authorization", `Bearer ${token}`);
  assert.equal(res.status, 400);
});
