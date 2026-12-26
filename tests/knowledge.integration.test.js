/**
 * AI auto-reply Phase A1 — knowledge base: chunker, tokenizer, BM25 retrieval,
 * text/file ingestion, limits, isolation, Pro gating of aiAutoReply settings.
 * No LLM involved. Run with: npm test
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

const TEST_PORT = 58741;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-knowledge";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-knowledge";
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
const DAY = 24 * 60 * 60 * 1000;

test.before(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_knowledge_test");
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

async function setup({ pro = true } = {}) {
  const Tenant = require("../src/models/Tenant");
  const email = `own-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const reg = await request(app).post("/api/v1/auth/register").send({ name: "Owner", email, password: "correcthorse1" });
  const tenantId = reg.body.data.tenant._id;
  if (pro) await Tenant.findByIdAndUpdate(tenantId, { plan: "pro", planExpiresAt: new Date(Date.now() + 30 * DAY) });
  const r = await request(app).post("/api/v1/properties").set("Authorization", `Bearer ${reg.body.data.accessToken}`).send({ name: "Shop" });
  return { token: reg.body.data.accessToken, tenantId, property: r.body.data.property };
}
const auth = (t) => ({ Authorization: `Bearer ${t.token}` });
const addText = (t, title, content) => request(app).post(`/api/v1/properties/${t.property._id}/knowledge/text`).set(auth(t)).send({ title, content });
const search = (t, query) => request(app).post(`/api/v1/properties/${t.property._id}/knowledge/search`).set(auth(t)).send({ query });
const upload = (t, name, buf) => request(app).post(`/api/v1/properties/${t.property._id}/knowledge/file`).set(auth(t)).attach("file", buf, name);

const FAQ = `# Shipping
We ship within Ghana in 2 to 3 business days. Delivery to Accra is free for orders over 200 cedis. International shipping is not available yet.

# Returns and refunds
You can return unused items within 14 days of delivery for a full refund. Refunds are paid back to your mobile money wallet within 5 working days.

# Opening hours
Our shop in Osu is open Monday to Saturday from 9am to 6pm. We are closed on Sundays and public holidays.

# Payment
We accept MTN MoMo, Telecel Cash and card payments. Cash on delivery is available in Accra only.`;

// ─── chunker + tokenizer ───────────────────────────────────────────────────

test("chunker keeps the heading with its text and splits long text into overlapping ~200-word chunks", () => {
  const { chunkText } = require("../src/services/knowledge/chunker");
  const faq = chunkText(FAQ);
  assert.equal(faq.length, 4);
  assert.match(faq[1], /^Returns and refunds\n/);

  const long = Array.from({ length: 700 }, (_, i) => `word${i}`).join(" ");
  const chunks = chunkText(long);
  assert.ok(chunks.length >= 3 && chunks.length <= 4, `got ${chunks.length}`);
  const words = chunks.map((c) => c.split(" "));
  assert.ok(words.every((w) => w.length <= 235));
  // overlap: the tail of chunk 0 reappears at the head of chunk 1
  assert.deepEqual(words[0].slice(-30), words[1].slice(0, 30));
  // every word is covered
  assert.ok(chunks.join(" ").includes("word699") && chunks[0].startsWith("word0"));
});

test("CSV rows become 'Header: value' lines; quoted commas survive", () => {
  const { chunkText } = require("../src/services/knowledge/chunker");
  const out = chunkText('item,price,notes\nT-shirt,50,"Cotton, blue"\nMug,20,\n', { format: "csv" }).join("\n");
  assert.match(out, /item: T-shirt; price: 50; notes: Cotton, blue/);
  assert.match(out, /item: Mug; price: 20/);
});

test("control characters in uploads are neutralised", () => {
  const { chunkText } = require("../src/services/knowledge/chunker");
  const dirty = "hello" + String.fromCharCode(0) + "world" + String.fromCharCode(7) + "again";
  const out = chunkText(dirty).join("");
  for (const ch of out) assert.ok(ch.codePointAt(0) >= 32 || ch === "\n" || ch === "\t");
  assert.match(out, /hello world again/);
});

test("tokenizer: stopwords dropped, plural/verb forms match", () => {
  const { tokenize } = require("../src/services/knowledge/tokenize");
  assert.deepEqual(tokenize("How do I get a refund?"), ["refund"]);
  assert.deepEqual(tokenize("I also want to know about any prizes, don't you?"), ["priz"], "conversational filler and apostrophe stubs are dropped");
  for (const [a, b] of [["price", "prices"], ["prices", "priced"], ["size", "sizes"], ["box", "boxes"], ["match", "matches"], ["delivery", "deliveries"], ["ship", "shipping"], ["offer", "offered"], ["delivery", "deliver"], ["deliver", "delivered"], ["deliveries", "delivering"], ["policy", "policies"], ["warranty", "warranties"]]) assert.deepEqual(tokenize(a), tokenize(b), `${a} ~ ${b}`);
  assert.deepEqual(tokenize("shipping ships shipped"), ["ship", "ship", "ship"]);
  assert.deepEqual(tokenize("Refunds refunded"), ["refund", "refund"]);
});

// ─── retrieval ─────────────────────────────────────────────────────────────

test("retrieval returns the relevant chunk for real questions, in the visitor's own wording", async () => {
  const t = await setup();
  assert.equal((await addText(t, "Store FAQ", FAQ)).status, 201);
  const top = async (q) => (await search(t, q)).body.data.results;

  assert.match((await top("Do you ship to Kumasi and how long does delivery take?"))[0].text, /2 to 3 business days/);
  assert.match((await top("can I get my money refunded if I return something"))[0].text, /14 days/);
  assert.match((await top("what time do you open on saturday"))[0].text, /9am to 6pm/);
  assert.match((await top("do you take momo"))[0].text, /MTN MoMo/);
});

test("retrieval says nothing when nothing relevant exists (so the caller hands off instead of guessing)", async () => {
  const t = await setup();
  await addText(t, "Store FAQ", FAQ);
  for (const q of [
    "what is the weather like on mars", "asdf qwerty", "hello", "   ", "?!",
    "I want to sell my old laptop and buy a house in Accra", // one incidental overlap ("accra") among many unrelated terms
  ]) {
    const r = await search(t, q === "   " || q === "?!" ? q + "x" : q);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.data.results, [], `expected no results for: ${q}`);
  }
  assert.equal((await search(t, "   ")).status, 400, "blank query is a validation error");
});

test("retrieval never crosses properties or tenants", async () => {
  const a = await setup(); const b = await setup();
  await addText(a, "A FAQ", "Our secret discount code for staff is BLUEFISH42 and it is valid all year.");
  await addText(b, "B FAQ", FAQ);
  const r = await search(b, "what is the staff discount code");
  assert.deepEqual(r.body.data.results, []);
  const { retrieve } = require("../src/services/knowledge/retrieve");
  assert.equal((await retrieve(b.property._id, "staff discount code")).length, 0);
  assert.equal((await retrieve(a.property._id, "staff discount code")).length, 1);
});

// ─── ingestion, limits, plan gating ────────────────────────────────────────

test("adding needs Pro; listing/searching/removing work on any plan", async () => {
  const free = await setup({ pro: false });
  const res = await addText(free, "FAQ", FAQ);
  assert.equal(res.status, 403);
  assert.equal((await request(app).get(`/api/v1/properties/${free.property._id}/knowledge`).set(auth(free))).status, 200);
  assert.equal((await search(free, "shipping")).status, 200);

  // A lapsed tenant can still see and delete what they added while Pro.
  const t = await setup();
  const added = await addText(t, "FAQ", FAQ);
  const Tenant = require("../src/models/Tenant");
  await Tenant.findByIdAndUpdate(t.tenantId, { planExpiresAt: new Date(Date.now() - 10 * DAY) });
  assert.equal((await addText(t, "More", "x y z")).status, 403);
  const del = await request(app).delete(`/api/v1/properties/${t.property._id}/knowledge/${added.body.data.source._id}`).set(auth(t));
  assert.equal(del.status, 200);
  const KnowledgeChunk = require("../src/models/KnowledgeChunk");
  assert.equal(await KnowledgeChunk.countDocuments({ propertyId: t.property._id }), 0, "chunks removed with the source");
});

test("re-adding the same title replaces it (no duplicate chunks)", async () => {
  const t = await setup();
  await addText(t, "FAQ", FAQ);
  await addText(t, "FAQ", "# Shipping\nWe now ship worldwide in 10 days.");
  const KnowledgeChunk = require("../src/models/KnowledgeChunk");
  const KnowledgeSource = require("../src/models/KnowledgeSource");
  assert.equal(await KnowledgeSource.countDocuments({ propertyId: t.property._id }), 1);
  assert.equal(await KnowledgeChunk.countDocuments({ propertyId: t.property._id }), 1);
  assert.match((await search(t, "ship worldwide")).body.data.results[0].text, /10 days/);
  const old = (await search(t, "refund 14 days")).body.data.results;
  assert.ok(old.every((r) => !/refund|14 days/i.test(r.text)), "old content is gone (a partial match on 'days' is fine)");
});

test("limits: too many items, a full knowledge base, and oversize pasted text are refused with clear codes", async () => {
  const t = await setup();
  const { LIMITS } = require("../src/services/knowledge/ingest");
  for (let i = 0; i < LIMITS.maxSources; i++) assert.equal((await addText(t, `Item ${i}`, `note number ${i} about topic${i}`)).status, 201);
  const over = await addText(t, "One too many", "another note");
  assert.equal(over.status, 422);
  assert.equal(over.body.code, "SOURCE_LIMIT");

  const t2 = await setup();
  const KnowledgeChunk = require("../src/models/KnowledgeChunk");
  const KnowledgeSource = require("../src/models/KnowledgeSource");
  const src = await KnowledgeSource.create({ propertyId: t2.property._id, tenantId: t2.tenantId, type: "text", title: "filler" });
  await KnowledgeChunk.insertMany(Array.from({ length: LIMITS.maxChunks }, (_, i) => ({ propertyId: t2.property._id, sourceId: src._id, sourceTitle: "filler", ord: i, text: "x", tokens: [] })));
  const full = await addText(t2, "Extra", "some more text");
  assert.equal(full.status, 422);
  assert.equal(full.body.code, "CHUNK_LIMIT");

  const t3 = await setup();
  const big = await request(app).post(`/api/v1/properties/${t3.property._id}/knowledge/text`).set(auth(t3)).send({ title: "Huge", content: "word ".repeat(40000) });
  assert.equal(big.status, 413);
});

test("file upload: .txt, .md and .csv are accepted and searchable; BOM stripped", async () => {
  const t = await setup();
  const bom = String.fromCharCode(0xFEFF);
  assert.equal((await upload(t, "faq.txt", Buffer.from(bom + FAQ, "utf8"))).status, 201);
  assert.equal((await upload(t, "notes.md", Buffer.from("# Warranty\nAll electronics carry a 12 month warranty.", "utf8"))).status, 201);
  assert.equal((await upload(t, "prices.csv", Buffer.from("item,price\nBlue mug,20 cedis\nRed hat,35 cedis\n", "utf8"))).status, 201);

  assert.match((await search(t, "how long is the warranty")).body.data.results[0].text, /12 month/);
  assert.match((await search(t, "price of the red hat")).body.data.results[0].text, /35 cedis/);
  const KnowledgeChunk = require("../src/models/KnowledgeChunk");
  const first = await KnowledgeChunk.findOne({ propertyId: t.property._id, sourceTitle: "faq.txt" });
  assert.ok(!first.text.includes(bom));
});

test("file upload rejects wrong types, binaries renamed to .txt, oversize files, and missing files", async () => {
  const t = await setup();
  const exe = await upload(t, "run.exe", Buffer.from("MZ..."));
  assert.equal(exe.status, 400);
  assert.equal(exe.body.code, "BAD_FILE_TYPE");

  const binary = await upload(t, "sneaky.txt", Buffer.from([0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28, 0xa0, 0xa1]));
  assert.equal(binary.status, 415);
  assert.equal(binary.body.code, "NOT_TEXT");

  const huge = await upload(t, "big.txt", Buffer.alloc(1024 * 1024 + 10, "a"));
  assert.equal(huge.status, 413);

  const none = await request(app).post(`/api/v1/properties/${t.property._id}/knowledge/file`).set(auth(t));
  assert.equal(none.status, 400);
});

test("isolation and roles: another tenant gets 404 everywhere; a plain agent is refused; an admin agent works", async () => {
  const a = await setup(); const b = await setup();
  const added = await addText(a, "Private", "Our wholesale price list is confidential.");
  const base = `/api/v1/properties/${a.property._id}/knowledge`;
  assert.equal((await request(app).get(base).set(auth(b))).status, 404);
  assert.equal((await request(app).post(`${base}/text`).set(auth(b)).send({ title: "x", content: "y" })).status, 404);
  assert.equal((await request(app).post(`${base}/search`).set(auth(b)).send({ query: "wholesale" })).status, 404);
  assert.equal((await request(app).delete(`${base}/${added.body.data.source._id}`).set(auth(b))).status, 404);
  assert.equal((await request(app).delete(`${base}/not-an-id`).set(auth(a))).status, 400);

  const Agent = require("../src/models/Agent");
  const { generateAccessToken } = require("../src/utils/jwt");
  const mk = async (role) => {
    const ag = await Agent.create({ tenantId: a.tenantId, name: role, email: `${role}-${Date.now()}@example.test`, role, status: "active" });
    return { Authorization: `Bearer ${generateAccessToken({ id: ag._id.toString(), type: "agent", tokenVersion: ag.tokenVersion || 0 })}` };
  };
  assert.equal((await request(app).get(base).set(await mk("agent"))).status, 403);
  assert.equal((await request(app).get(base).set(await mk("admin"))).status, 200);
});

// ─── settings ──────────────────────────────────────────────────────────────

test("aiAutoReply setting: Free can't enable (403 with reason) but can disable; Pro can enable and set the fallback; input validated", async () => {
  const free = await setup({ pro: false });
  const put = (t, aiAutoReply) => request(app).put(`/api/v1/properties/${t.property._id}`).set(auth(t)).send({ settings: { aiAutoReply } });
  const denied = await put(free, { enabled: true });
  assert.equal(denied.status, 403);
  assert.match(denied.body.message, /requires a Pro plan/);
  assert.equal((await put(free, { enabled: false })).status, 200);

  const pro = await setup();
  const ok = await put(pro, { enabled: true, fallbackMessage: "We'll be right with you." });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.data.property.settings.aiAutoReply.enabled, true);
  assert.equal(ok.body.data.property.settings.aiAutoReply.fallbackMessage, "We'll be right with you.");
  assert.equal((await put(pro, { fallbackMessage: "x".repeat(301) })).status, 400);
  assert.equal((await put(pro, { enabled: "yes please" })).status, 400);

  // A tenant whose Pro lapsed must still be able to switch it OFF.
  const Tenant = require("../src/models/Tenant");
  await Tenant.findByIdAndUpdate(pro.tenantId, { planExpiresAt: new Date(Date.now() - 10 * DAY) });
  assert.equal((await put(pro, { enabled: false })).status, 200);
  assert.equal((await put(pro, { enabled: true })).status, 403);
});

test("GET /properties (the list the app's property screens read from) includes aiAutoReply", async () => {
  // Regression: the list endpoint prunes settings to an explicit allowlist —
  // aiAutoReply was left off it, so the mobile app's toggle always read
  // enabled:false from the list even after a successful PUT set it true.
  const t = await setup();
  const put = await request(app)
    .put(`/api/v1/properties/${t.property._id}`)
    .set(auth(t))
    .send({ settings: { aiAutoReply: { enabled: true, fallbackMessage: "We will reply soon." } } });
  assert.equal(put.status, 200);

  const list = await request(app).get("/api/v1/properties").set(auth(t));
  assert.equal(list.status, 200);
  const p = list.body.data.properties.find((x) => x._id === t.property._id);
  assert.ok(p, "property missing from the list");
  assert.equal(p.settings.aiAutoReply.enabled, true);
  assert.equal(p.settings.aiAutoReply.fallbackMessage, "We will reply soon.");
});
