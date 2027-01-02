/**
 * Helply content sync (part 1, backend): page ids, KnowledgePage swap, sync client (retries, status codes,
 * keep lists), triggers, Sync now route, flags and property deletion. Helply is a mocked fetch: no real call.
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

const TEST_PORT = 58761;
process.env.NODE_ENV = "development";
process.env.PORT = "0";
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-hsync";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-hsync";
process.env.JWT_ACCESS_EXPIRES = "15m";
process.env.JWT_REFRESH_EXPIRES = "7d";
process.env.APP_URL = `http://localhost:${TEST_PORT}`;
process.env.APP_NAME = "ChatFlow";
process.env.SUPER_ADMIN_TOKEN = "test-admin-token-0123456789";
process.env.EMAIL_SERVICE_URL = "http://127.0.0.1:1";
process.env.EMAIL_API_KEY = "test";
process.env.TRUST_PROXY = "loopback";
process.env.RATE_LIMIT_AUTH_WINDOW_MS = "60000";
process.env.RATE_LIMIT_AUTH_MAX = "1000";
process.env.RATE_LIMIT_GENERAL_WINDOW_MS = "60000";
process.env.RATE_LIMIT_GENERAL_MAX = "1000";

const { createFixtureSite } = require("./helpers/fixtureSite");

let mongod, app, request, mongoose, site, PORT;
const DAY = 24 * 60 * 60 * 1000;
const HELPLY = "https://helply.test";
const KEY = "hr_live_testkey1234567890";
const local = () => ({ allowIps: ["127.0.0.1"], allowAnyPort: true, timeoutMs: 1500 });
const domain = () => `http://127.0.0.1:${PORT}`;

// ── mocked Helply (global fetch) ────────────────────────────────────────────
const realFetch = global.fetch;
const hp = { calls: [], handler: null, gate: null };
const json = (status, body, headers = {}) => ({ status, body, headers });
const defaultHandler = (method, p) => {
  if (method === "GET" && p === "/v1/relay/knowledge/sources") {
    return json(200, { sources: [], limits: { page: { sources: 50, charactersPerSource: 20000, charactersTotal: 600000 }, document: { sources: 20, charactersPerSource: 100000, charactersTotal: 400000 } }, writable: true });
  }
  if (method === "PUT") return json(200, { status: "created" });
  if (method === "POST" && p === "/v1/relay/knowledge/sync-complete") return json(200, { removed: 0, kept: 1 });
  if (method === "DELETE") return json(p.includes("?kind=") ? 200 : 200, { removed: 0 });
  return json(200, {});
};
global.fetch = async (url, opts = {}) => {
  if (!String(url).startsWith(HELPLY)) return realFetch(url, opts);
  const p = String(url).slice(HELPLY.length);
  const body = opts.body ? JSON.parse(opts.body) : null;
  const rec = { method: opts.method || "GET", path: p, body, auth: opts.headers?.Authorization };
  hp.calls.push(rec);
  if (hp.gate && rec.method === "PUT") await hp.gate(rec);
  const r = (hp.handler || defaultHandler)(rec.method, p, body, rec) || defaultHandler(rec.method, p);
  return new Response(r.status === 204 ? null : JSON.stringify(r.body ?? {}), { status: r.status, headers: r.headers });
};
const sync = () => hp.calls.filter((c) => c.path.startsWith("/v1/relay/knowledge"));
const puts = () => hp.calls.filter((c) => c.method === "PUT");
const completes = () => hp.calls.filter((c) => c.path === "/v1/relay/knowledge/sync-complete");

const svc = () => require("../src/services/helplyContentSync.service");
const indexer = () => require("../src/services/knowledge/siteIndexer");
const Source = () => require("../src/models/KnowledgeSource");
const Page = () => require("../src/models/KnowledgePage");
const Chunk = () => require("../src/models/KnowledgeChunk");
const Prop = () => require("../src/models/Property");
const pages = require("../src/services/knowledge/pages");

let sleeps;
test.before(async () => {
  site = createFixtureSite();
  PORT = await site.start();
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_hsync_test");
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
  global.fetch = realFetch;
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
  await site.close();
  setImmediate(() => process.exit(0));
});
test.beforeEach(() => {
  hp.calls.length = 0; hp.handler = null; hp.gate = null;
  process.env.HELPLY_CONTENT_SYNC_ENABLED = "true";
  site.hits.length = 0; site.state.robots = "User-agent: *\nDisallow: /private\n"; site.state.robotsStatus = 200; site.state.failAbout = false;
  site.state.aboutText = "We are a family-run shop in Osu selling shoes and bags. Delivery in Accra takes 2 to 3 days.";
  sleeps = [];
  svc()._internals.sleep = async (ms) => { sleeps.push(ms); };
});

async function setup({ pro = true, helply = true, syncContent } = {}) {
  const Tenant = require("../src/models/Tenant");
  const helplySvc = require("../src/services/helply.service");
  const email = `own-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const reg = await request(app).post("/api/v1/auth/register").send({ name: "Owner", email, password: "correcthorse1" });
  const token = reg.body.data.accessToken;
  const tenantId = reg.body.data.tenant._id;
  if (pro) await Tenant.findByIdAndUpdate(tenantId, { plan: "pro", planExpiresAt: new Date(Date.now() + 30 * DAY) });
  const r = await request(app).post("/api/v1/properties").set("Authorization", `Bearer ${token}`).send({ name: "Osu Shop", domain: domain() });
  const id = r.body.data.property._id;
  if (helply) {
    await Prop().findByIdAndUpdate(id, { "settings.helply.enabled": true, "settings.helply.baseUrl": HELPLY, "settings.helply.relayKeyEnc": helplySvc.encrypt(KEY), "settings.helply.relayKeyPrefix": KEY.slice(0, 12), ...(syncContent === undefined ? {} : { "settings.helply.syncContent": syncContent }) });
  }
  return { token, tenantId, id, property: await Prop().findById(id) };
}
const auth = (t) => ({ Authorization: `Bearer ${t.token}` });
const kurl = (t, p = "") => `/api/v1/properties/${t.id}/knowledge${p}`;
const addText = (t, title, content) => request(app).post(kurl(t, "/text")).set(auth(t)).send({ title, content });
const helplyState = async (t) => (await Prop().findById(t.id)).settings.helply;
const settled = async (t) => {
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setTimeout(r, 25));
    const h = await helplyState(t);
    if (h.syncStatus !== "syncing" && h.syncStatus !== "idle") return h;
  }
  throw new Error("sync never settled");
};
const reindex = async (t) => {
  await Source().updateOne({ propertyId: t.id, type: "site" }, { $set: { reindexAttempts: [] } });
  return (await indexer().startReindex({ property: await Prop().findById(t.id), fetchOptions: local() })).done;
};

// ── page ids ────────────────────────────────────────────────────────────────
test("pageId: host lower-cased, fragment and trailing slash dropped, query kept and sorted, tracking keys removed", () => {
  const n = pages.normalizeUrl;
  assert.equal(n("https://Shop.EXAMPLE/Delivery/#top"), "https://shop.example/Delivery");
  assert.equal(n("https://shop.example/delivery/"), "https://shop.example/delivery");
  assert.equal(n("https://shop.example/"), "https://shop.example");
  assert.equal(n("https://shop.example/p?b=2&a=1"), "https://shop.example/p?a=1&b=2");
  assert.equal(n("https://shop.example/p?utm_source=x&id=1&fbclid=z&gclid=q&UTM_medium=m"), "https://shop.example/p?id=1");
  assert.equal(n("https://shop.example/p?utm_source=x"), "https://shop.example/p");
  assert.notEqual(pages.pageId("https://shop.example/p?id=1"), pages.pageId("https://shop.example/p?id=2"));
  assert.equal(pages.pageId("https://shop.example/p?b=2&a=1&utm_campaign=z"), pages.pageId("https://SHOP.example/p/?a=1&b=2#x"));
  assert.match(pages.pageId("https://shop.example/"), /^pg_[0-9a-f]{24}$/);
});

// ── KnowledgePage written and swapped ───────────────────────────────────────
test("index writes KnowledgePage rows with the chunks; re-index swaps them; a failed crawl keeps the old pages", async () => {
  process.env.HELPLY_CONTENT_SYNC_ENABLED = "false";
  const t = await setup({ helply: false });
  await reindex(t);
  const src = await Source().findOne({ propertyId: t.id, type: "site" });
  assert.equal(src.status, "ready");
  const rows = await Page().find({ propertyId: t.id });
  assert.ok(rows.length >= 4 && rows.length <= 30);
  assert.ok(rows.every((r) => /^pg_[0-9a-f]{24}$/.test(r.pageId) && r.url.startsWith("http") && r.text.length <= 20000 && r.hash.length === 64));
  assert.equal(new Set(rows.map((r) => r.pageId)).size, rows.length);
  const about = rows.find((r) => r.url.endsWith("/about"));
  assert.match(about.text, /2 to 3 days/);
  assert.equal(new Set(rows.map((r) => r.batch)).size, 1);
  const chunkBatch = (await Chunk().findOne({ sourceId: src._id })).batch;
  assert.equal(rows[0].batch, chunkBatch, "same generation as the chunks");

  site.state.aboutText = "We are a family-run shop in Osu. Delivery in Accra now takes one week.";
  await reindex(t);
  const after = await Page().find({ propertyId: t.id });
  assert.ok(after.every((r) => r.batch !== rows[0].batch), "old generation gone");
  assert.match(after.find((r) => r.url.endsWith("/about")).text, /one week/);
  assert.equal(await Page().countDocuments({ propertyId: t.id, text: /2 to 3 days/ }), 0);

  site.state.robots = "User-agent: *\nDisallow: /";
  await reindex(t);
  const kept = await Page().find({ propertyId: t.id });
  assert.equal(kept.length, after.length, "failed crawl leaves the old pages");
  assert.equal(kept[0].batch, after[0].batch);
});

test("removing a knowledge source removes its pages", async () => {
  process.env.HELPLY_CONTENT_SYNC_ENABLED = "false";
  const t = await setup({ helply: false });
  await reindex(t);
  const src = await Source().findOne({ propertyId: t.id, type: "site" });
  assert.ok(await Page().countDocuments({ propertyId: t.id }));
  const r = await request(app).delete(kurl(t, `/${src._id}`)).set(auth(t));
  assert.equal(r.status, 200);
  assert.equal(await Page().countDocuments({ propertyId: t.id }), 0);
});

// ── flags ───────────────────────────────────────────────────────────────────
test("global flag off: no outbound content call from any trigger or Sync now", async () => {
  process.env.HELPLY_CONTENT_SYNC_ENABLED = "false";
  const t = await setup();
  await reindex(t);
  await addText(t, "Hours", "We are open from nine to five every day of the week.");
  const r = await request(app).post(kurl(t, "/sync-helply")).set(auth(t));
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "SYNC_DISABLED");
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(hp.calls.length, 0);
  const del = await request(app).delete(`/api/v1/properties/${t.id}`).set(auth(t));
  assert.equal(del.status, 200);
  assert.equal(hp.calls.length, 0);
});

test("per-property switch off: no call; default follows Helply being enabled; the key is never exposed", async () => {
  const off = await setup({ syncContent: false });
  await reindex(off);
  await addText(off, "Hours", "We are open from nine to five every day of the week.");
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(sync().length, 0);

  const on = await setup();
  const list = await request(app).get(kurl(on)).set(auth(on));
  assert.equal(list.body.data.helplySync.syncContent, true);
  const noHelply = await setup({ helply: false });
  assert.equal((await request(app).get(kurl(noHelply)).set(auth(noHelply))).body.data.helplySync.syncContent, false);

  const got = await request(app).get(`/api/v1/properties/${on.id}`).set(auth(on));
  const text = JSON.stringify(got.body);
  assert.ok(!text.includes(KEY) && !text.includes("relayKeyEnc"));
  assert.equal(got.body.data.property.settings.helply.syncContent, true);
  assert.equal(got.body.data.property.settings.helply.syncStatus, "idle");
  const put = await request(app).put(`/api/v1/properties/${on.id}`).set(auth(on)).send({ settings: { helply: { syncContent: false } } });
  assert.equal(put.status, 200);
  assert.equal(put.body.data.property.settings.helply.syncContent, false);
  assert.equal((await request(app).put(`/api/v1/properties/${on.id}`).set(auth(on)).send({ settings: { helply: { syncContent: "maybe" } } })).status, 400);
});

// ── triggers ────────────────────────────────────────────────────────────────
test("trigger: successful site index sends every page, then sync-complete for pages only with exactly those ids", async () => {
  const t = await setup();
  await reindex(t);
  const h = await settled(t);
  assert.equal(h.syncStatus, "synced");
  const rows = await Page().find({ propertyId: t.id });
  assert.equal(puts().length, rows.length);
  assert.ok(puts().every((c) => c.auth === `Bearer ${KEY}` && c.body.kind === "page" && c.body.url && c.body.title && c.body.text.length >= 20 && c.path.startsWith("/v1/relay/knowledge/sources/pg_")));
  assert.equal(hp.calls[0].method, "GET");
  assert.equal(completes().length, 1);
  assert.equal(completes()[0].body.kind, "page");
  assert.deepEqual([...completes()[0].body.keep].sort(), rows.map((r) => r.pageId).sort());
  assert.deepEqual([...completes()[0].body.keep].sort(), puts().map((c) => c.path.split("/").pop()).sort());
  assert.ok(hp.calls.findIndex((c) => c.path.endsWith("sync-complete")) > hp.calls.findLastIndex((c) => c.method === "PUT"), "sync-complete after the last PUT");
  assert.equal(h.syncedItems, rows.length);
  assert.ok(h.syncedAt);
  assert.equal(h.syncError, null);
});

test("trigger: a failed crawl (old index kept) sends nothing", async () => {
  process.env.HELPLY_CONTENT_SYNC_ENABLED = "false";
  const t = await setup();
  await reindex(t);
  process.env.HELPLY_CONTENT_SYNC_ENABLED = "true";
  site.state.robots = "User-agent: *\nDisallow: /";
  await reindex(t);
  await new Promise((res) => setTimeout(res, 150));
  assert.equal(sync().length, 0);
  assert.equal((await Source().findOne({ propertyId: t.id, type: "site" })).status, "ready");
});

test("the index is unaffected when Helply is down or the sync client throws", async () => {
  const t = await setup();
  hp.handler = () => json(503, {});
  await reindex(t);
  const src = await Source().findOne({ propertyId: t.id, type: "site" });
  assert.equal(src.status, "ready");
  assert.ok(src.pagesIndexed >= 4);
  assert.ok(await Chunk().countDocuments({ sourceId: src._id }));
  await settled(t);
});

test("trigger: adding text sends that document (kind document, src_ id) and syncs the document kind only", async () => {
  const t = await setup();
  const r = await addText(t, "Opening hours", "We are open from nine to five every day of the week, including holidays.");
  assert.equal(r.status, 201);
  await settled(t);
  assert.equal(puts().length, 1);
  assert.equal(puts()[0].path, `/v1/relay/knowledge/sources/src_${r.body.data.source._id}`);
  assert.deepEqual(puts()[0].body, { kind: "document", title: "Opening hours", text: "We are open from nine to five every day of the week, including holidays." });
  assert.equal(completes().length, 1);
  assert.deepEqual(completes()[0].body, { kind: "document", keep: [`src_${r.body.data.source._id}`] });
  assert.equal(sync().filter((c) => /kind=page|"page"/.test(c.path + JSON.stringify(c.body))).length, 0);
});

test("documents: CSV sent as text lines, long text cut at 100,000, text under 20 characters skipped, replace swaps the id", async () => {
  const t = await setup();
  const csv = "Item,Price\nShoes,120\nBags,90\n";
  const up = await request(app).post(kurl(t, "/file")).set(auth(t)).attach("file", Buffer.from(csv), "prices.csv");
  assert.equal(up.status, 201);
  await settled(t);
  assert.equal(puts()[0].body.text, "Item: Shoes; Item: 120\nItem: Bags; Item: 90".replace(/Item: (\d+)/g, "Price: $1"));
  hp.calls.length = 0;
  await addText(t, "Tiny", "too short"); // under 20 chars: not sent
  await settled(t);
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!puts().some((c) => c.body.title === "Tiny"));
  hp.calls.length = 0;
  const big = { body: { data: { source: await Source().create({ propertyId: t.id, tenantId: t.tenantId, type: "text", title: "Big", syncText: "x".repeat(150000) }) } } };
  assert.ok(await svc().start(t.id, { scope: "documents", manual: true }));
  await new Promise((r) => setTimeout(r, 100)); await settled(t);
  await new Promise((r) => setTimeout(r, 100));
  const sent = puts().find((c) => c.body.title === "Big");
  assert.equal(sent.body.text.length, 100000);
  // replace: same title -> new source id, old one dropped by the keep list
  hp.calls.length = 0;
  const again = await addText(t, "Big", "Short replacement text that is long enough to send.");
  await settled(t);
  await new Promise((r) => setTimeout(r, 100));
  const keep = completes().at(-1).body.keep;
  assert.ok(keep.includes(`src_${again.body.data.source._id}`) && !keep.includes(`src_${big.body.data.source._id}`));
});

test("trigger: removing a document re-syncs documents; removing the last one clears the kind instead of an empty keep list", async () => {
  const t = await setup();
  const a = await addText(t, "A", "Document A has enough text to be synced to Helply.");
  await settled(t);
  const b = await addText(t, "B", "Document B has enough text to be synced to Helply.");
  await new Promise((r) => setTimeout(r, 100)); await settled(t);
  hp.calls.length = 0;
  await request(app).delete(kurl(t, `/${a.body.data.source._id}`)).set(auth(t));
  await new Promise((r) => setTimeout(r, 150)); await settled(t);
  assert.deepEqual(completes().at(-1).body, { kind: "document", keep: [`src_${b.body.data.source._id}`] });
  hp.calls.length = 0;
  await request(app).delete(kurl(t, `/${b.body.data.source._id}`)).set(auth(t));
  await new Promise((r) => setTimeout(r, 150)); await settled(t);
  assert.equal(completes().length, 0, "never an empty keep list");
  const del = hp.calls.find((c) => c.method === "DELETE");
  assert.equal(del.path, "/v1/relay/knowledge/sources?kind=document");
});

test("trigger: switching Helply on sends both kinds; never twice for an unrelated save", async () => {
  const t = await setup({ helply: false });
  await reindex(t);
  await addText(t, "Hours", "We are open from nine to five every day of the week.");
  assert.equal(sync().length, 0);
  const r = await request(app).put(`/api/v1/properties/${t.id}`).set(auth(t)).send({ settings: { helply: { baseUrl: HELPLY, relayKey: KEY, enabled: true } } });
  assert.equal(r.status, 200, r.text);
  await settled(t);
  assert.deepEqual(completes().map((c) => c.body.kind).sort(), ["document", "page"]);
  const kinds = puts().map((c) => c.body.kind);
  assert.ok(kinds.includes("page") && kinds.includes("document"));
  hp.calls.length = 0;
  await request(app).put(`/api/v1/properties/${t.id}`).set(auth(t)).send({ settings: { welcomeMessage: "Hi there" } });
  await new Promise((res) => setTimeout(res, 100));
  assert.equal(sync().length, 0);
});

test("keep lists never cross kinds: a document-only sync never names a page id and vice versa", async () => {
  const t = await setup();
  await reindex(t); await settled(t);
  await addText(t, "Hours", "We are open from nine to five every day of the week.");
  await new Promise((r) => setTimeout(r, 100)); await settled(t);
  for (const c of completes()) {
    const prefix = c.body.kind === "page" ? "pg_" : "src_";
    assert.ok(c.body.keep.length && c.body.keep.every((id) => id.startsWith(prefix)), `${c.body.kind} keep list`);
  }
});

// ── Sync now ────────────────────────────────────────────────────────────────
test("Sync now: needs sign-in, owner/admin, Pro; starts both kinds; status shows on the list", async () => {
  const t = await setup();
  await reindex(t); await settled(t);
  await addText(t, "Hours", "We are open from nine to five every day of the week.");
  await new Promise((r) => setTimeout(r, 100)); await settled(t);
  hp.calls.length = 0;

  assert.equal((await request(app).post(kurl(t, "/sync-helply"))).status, 401);
  const free = await setup({ pro: false });
  assert.equal((await request(app).post(kurl(free, "/sync-helply")).set(auth(free))).status, 403);
  const other = await setup();
  assert.equal((await request(app).post(kurl(t, "/sync-helply")).set(auth(other))).status, 404, "another tenant's property");

  const ok = await request(app).post(kurl(t, "/sync-helply")).set(auth(t));
  assert.equal(ok.status, 202);
  assert.equal(ok.body.data.helplySync.syncStatus, "syncing");
  const h = await settled(t);
  assert.equal(h.syncStatus, "synced");
  assert.deepEqual(completes().map((c) => c.body.kind), ["page", "document"]);
  const list = await request(app).get(kurl(t)).set(auth(t));
  const s = list.body.data.helplySync;
  assert.equal(s.syncStatus, "synced");
  assert.ok(s.syncedAt);
  assert.equal(s.syncedItems, (await Page().countDocuments({ propertyId: t.id })) + 1);
  assert.equal(s.syncError, null);
  assert.ok(!JSON.stringify(list.body).includes(KEY));

  const noHelply = await setup({ helply: false });
  const r = await request(app).post(kurl(noHelply, "/sync-helply")).set(auth(noHelply));
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "SYNC_HELPLY_OFF");
});

test("Sync now rejects a malformed property id", async () => {
  const t = await setup();
  const r = await request(app).post(`/api/v1/properties/nope/knowledge/sync-helply`).set(auth(t));
  assert.equal(r.status, 400);
});

// ── retries and statuses ────────────────────────────────────────────────────
test("5xx and timeouts retry with 5 s, 30 s, 2 min backoff; the third attempt succeeds", async () => {
  const t = await setup();
  let n = 0;
  hp.handler = (m, p) => (m === "PUT" && n++ < 2 ? json(503, {}) : null);
  await addText(t, "Hours", "We are open from nine to five every day of the week.");
  const h = await settled(t);
  assert.equal(h.syncStatus, "synced");
  assert.deepEqual(sleeps, [5000, 30000]);
  assert.equal(puts().length, 3);
});

test("gives up after the third retry: failed, no sync-complete, next trigger starts fresh", async () => {
  const t = await setup();
  hp.handler = (m) => (m === "PUT" ? json(500, {}) : null);
  await addText(t, "Hours", "We are open from nine to five every day of the week.");
  const h = await settled(t);
  assert.equal(h.syncStatus, "failed");
  assert.match(h.syncError, /could not be reached/);
  assert.deepEqual(sleeps, [5000, 30000, 120000]);
  assert.equal(completes().length, 0);
  hp.handler = null; hp.calls.length = 0;
  await addText(t, "More", "More text that is certainly long enough to be sent.");
  const h2 = await settled(t);
  assert.equal(h2.syncStatus, "synced");
});

test("429 waits at least the RateLimit-Reset time; a network error counts as a timeout and retries", async () => {
  const t = await setup();
  let n = 0;
  hp.handler = (m) => (m === "PUT" && n++ === 0 ? json(429, { error: { code: "rate_limited" } }, { "ratelimit-reset": "45" }) : null);
  await addText(t, "Hours", "We are open from nine to five every day of the week.");
  await settled(t);
  assert.deepEqual(sleeps, [45000]);
  sleeps.length = 0;
  const realF = global.fetch; let k = 0;
  global.fetch = async (u, o) => { if (String(u).includes("/sources/src_") && k++ === 0) throw Object.assign(new Error("t"), { name: "TimeoutError" }); return realF(u, o); };
  try {
    await addText(t, "More", "More text that is certainly long enough to be sent.");
    await new Promise((r) => setTimeout(r, 50)); await settled(t);
    assert.ok(sleeps.includes(5000));
  } finally { global.fetch = realF; }
});

test("other 4xx are not retried", async () => {
  const t = await setup();
  hp.handler = (m) => (m === "PUT" ? json(400, { error: { code: "invalid_request", message: "bad" } }) : null);
  await addText(t, "Hours", "We are open from nine to five every day of the week.");
  const h = await settled(t);
  assert.equal(h.syncStatus, "failed");
  assert.equal(puts().length, 1);
  assert.deepEqual(sleeps, []);
  assert.equal(completes().length, 0);
});

test("404: marked unavailable, later triggers do nothing, Sync now tries again", async () => {
  const t = await setup();
  hp.handler = (m) => (m === "PUT" ? json(404, { error: { code: "sync_unavailable" } }) : null);
  await addText(t, "Hours", "We are open from nine to five every day of the week.");
  const h = await settled(t);
  assert.equal(h.syncStatus, "unavailable");
  assert.match(h.syncError, /not available/);
  assert.equal(completes().length, 0);
  hp.calls.length = 0;
  await addText(t, "More", "More text that is certainly long enough to be sent.");
  await reindex(t);
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(sync().length, 0, "stopped until a manual Sync now");
  hp.handler = null;
  const r = await request(app).post(kurl(t, "/sync-helply")).set(auth(t));
  assert.equal(r.status, 202);
  assert.equal((await settled(t)).syncStatus, "synced");
});

test("GET says writable:false -> unavailable, nothing written", async () => {
  const t = await setup();
  hp.handler = (m, p) => (m === "GET" ? json(200, { sources: [], writable: false }) : null);
  await addText(t, "Hours", "We are open from nine to five every day of the week.");
  assert.equal((await settled(t)).syncStatus, "unavailable");
  assert.equal(puts().length, 0);
});

test("401: key_rejected, Helply stays enabled, a new key resets it", async () => {
  const t = await setup();
  hp.handler = (m) => (m === "PUT" ? json(401, { error: { code: "invalid_relay_key" } }) : null);
  await addText(t, "Hours", "We are open from nine to five every day of the week.");
  const h = await settled(t);
  assert.equal(h.syncStatus, "key_rejected");
  assert.match(h.syncError, /rejected the relay key/);
  assert.equal(h.enabled, true);
  assert.ok(!JSON.stringify(h.toObject()).includes(KEY));
  assert.equal(completes().length, 0);
  hp.handler = null;
  await request(app).put(`/api/v1/properties/${t.id}`).set(auth(t)).send({ settings: { helply: { relayKey: KEY } } });
  assert.notEqual((await helplyState(t)).syncStatus, "key_rejected");
});

test("409 limit: error text recorded, no retry, no sync-complete", async () => {
  const t = await setup();
  hp.handler = (m) => (m === "PUT" ? json(409, { error: { code: "source_limit", message: "Document limit of 20 reached" } }) : null);
  await addText(t, "Hours", "We are open from nine to five every day of the week.");
  const h = await settled(t);
  assert.equal(h.syncStatus, "failed");
  assert.match(h.syncError, /Document limit of 20 reached/);
  assert.equal(puts().length, 1);
  assert.equal(completes().length, 0);
});

test("a partial failure (second PUT fails) does not call sync-complete", async () => {
  const t = await setup();
  await reindex(t); await settled(t);
  hp.calls.length = 0;
  let n = 0;
  hp.handler = (m) => (m === "PUT" && ++n === 3 ? json(400, { error: { code: "invalid_request" } }) : null);
  await request(app).post(kurl(t, "/sync-helply")).set(auth(t));
  assert.equal((await settled(t)).syncStatus, "failed");
  assert.equal(completes().length, 0);
});

test("Helply's limits from GET are obeyed: source count and characters per source", async () => {
  const t = await setup();
  hp.handler = (m) => (m === "GET" ? json(200, { writable: true, limits: { document: { sources: 1, charactersPerSource: 30, charactersTotal: 1000 }, page: { sources: 50, charactersPerSource: 20000, charactersTotal: 600000 } } }) : null);
  await addText(t, "One", "First document with a long enough body to be sent along.");
  await settled(t);
  hp.calls.length = 0;
  await addText(t, "Two", "Second document with a long enough body to be sent along.");
  const h = await settled(t);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(puts().length, 1, "only one source fits");
  assert.ok(puts()[0].body.text.length <= 30);
  assert.match(h.syncNote || (await helplyState(t)).syncNote, /skipped \(Helply limit\)/);
});

test("nothing to send and nothing sent before: no sync-complete and no delete", async () => {
  const t = await setup();
  const r = await request(app).post(kurl(t, "/sync-helply")).set(auth(t));
  assert.equal(r.status, 202);
  const h = await settled(t);
  assert.equal(h.syncStatus, "synced");
  assert.equal(completes().length, 0);
  assert.equal(hp.calls.filter((c) => c.method === "DELETE").length, 0);
  assert.equal(h.syncedItems, 0);
});

// ── one sync at a time ──────────────────────────────────────────────────────
test("one sync at a time per property: a second trigger waits, then the sync goes round once more", async () => {
  const t = await setup();
  let release; const gate = new Promise((r) => { release = r; });
  let entered; const inPut = new Promise((r) => { entered = r; });
  hp.gate = async () => { entered(); await gate; };
  await addText(t, "Hours", "We are open from nine to five every day of the week.");
  await inPut;
  assert.equal((await helplyState(t)).syncStatus, "syncing");
  const second = await svc().start(t.id, { scope: "all" });
  assert.equal(second.claimed, false);
  assert.equal(second.reason, "busy");
  const manual = await request(app).post(kurl(t, "/sync-helply")).set(auth(t));
  assert.equal(manual.status, 409);
  hp.gate = null;
  release();
  await settled(t);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await helplyState(t)).syncStatus, "synced");
  assert.equal(hp.calls.filter((c) => c.method === "GET").length, 2, "one extra round for the waiting trigger");
});

test("a sync stuck 'syncing' for longer than the stale window can be claimed again", async () => {
  const t = await setup();
  await Prop().updateOne({ _id: t.id }, { $set: { "settings.helply.syncStatus": "syncing", "settings.helply.syncStartedAt": new Date(Date.now() - 20 * 60 * 1000) } });
  const r = await svc().start(t.id, { scope: "all", manual: true });
  assert.equal(r.claimed, true);
  await r.done;
});

// ── property deletion ───────────────────────────────────────────────────────
test("deleting a property clears Helply's copy (retrying) and its pages; the delete itself is never blocked", async () => {
  const t = await setup();
  await reindex(t); await settled(t);
  hp.calls.length = 0;
  let n = 0;
  hp.handler = (m, p) => (m === "DELETE" && n++ < 2 ? json(503, {}) : null);
  const del = await request(app).delete(`/api/v1/properties/${t.id}`).set(auth(t));
  assert.equal(del.status, 200);
  for (let i = 0; i < 100 && !hp.calls.filter((c) => c.method === "DELETE").length > 2; i++) await new Promise((r) => setTimeout(r, 25));
  await new Promise((r) => setTimeout(r, 50));
  const dels = hp.calls.filter((c) => c.method === "DELETE");
  assert.equal(dels.length, 3);
  assert.ok(dels.every((c) => c.path === "/v1/relay/knowledge/sources" && c.auth === `Bearer ${KEY}`));
  assert.equal(await Page().countDocuments({ propertyId: t.id }), 0);
  assert.deepEqual(sleeps.slice(0, 2), [5000, 30000]);
});

test("Helply switched off, then property deleted: content is kept at switch-off, removed at deletion", async () => {
  const t = await setup();
  await addText(t, "Hours", "We are open from nine to five every day of the week.");
  await settled(t);
  hp.calls.length = 0;
  const off = await request(app).put(`/api/v1/properties/${t.id}`).set(auth(t)).send({ settings: { helply: { enabled: false } } });
  assert.equal(off.status, 200);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(hp.calls.length, 0, "switching off only stops syncing");
  await addText(t, "More", "More text that is certainly long enough to be sent.");
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(sync().length, 0);
  await request(app).delete(`/api/v1/properties/${t.id}`).set(auth(t));
  for (let i = 0; i < 100 && !hp.calls.length; i++) await new Promise((r) => setTimeout(r, 25));
  assert.equal(hp.calls.length, 1);
  assert.equal(hp.calls[0].method, "DELETE");
  assert.equal(hp.calls[0].path, "/v1/relay/knowledge/sources");
});

test("property that never synced: deletion makes no Helply call; a bounded job gives up after its retries", async () => {
  const fresh = await setup();
  await request(app).delete(`/api/v1/properties/${fresh.id}`).set(auth(fresh));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(hp.calls.length, 0);

  const t = await setup();
  await addText(t, "Hours", "We are open from nine to five every day of the week.");
  await settled(t);
  hp.calls.length = 0; sleeps.length = 0;
  hp.handler = (m) => (m === "DELETE" ? json(500, {}) : null);
  const ok = await svc().purgeDeletedProperty(t.id);
  assert.equal(ok, false);
  assert.equal(hp.calls.filter((c) => c.method === "DELETE").length, 6, "first try plus five retries, then stops");
});

// ── existing paths unchanged ────────────────────────────────────────────────
test("with the flags off the chat knowledge search and indexing behave as before", async () => {
  process.env.HELPLY_CONTENT_SYNC_ENABLED = "false";
  const t = await setup({ helply: false });
  await reindex(t);
  const r = await request(app).post(kurl(t, "/search")).set(auth(t)).send({ query: "how long does delivery to Accra take" });
  assert.match(r.body.data.results[0].text, /2 to 3 days/);
  const list = await request(app).get(kurl(t)).set(auth(t));
  assert.equal(list.body.data.sources[0].status, "ready");
  assert.ok(list.body.data.limits.maxSources);
});
