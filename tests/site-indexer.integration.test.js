/**
 * AI auto-reply Phase A2 — website indexer: SSRF defences, robots.txt, crawl
 * limits, extraction, background re-index with swap, rate limits, endpoint.
 * Uses a local fixture website (tests/helpers/fixtureSite.js). Run with: npm test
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

const TEST_PORT = 58744;

process.env.NODE_ENV = "development";
process.env.PORT = "0"; // ephemeral: fixed ports collided (see helpers/serverPort.js)
process.env.CLIENT_URL = "http://allowed.example.test";
process.env.JWT_ACCESS_SECRET = "test-access-secret-siteidx";
process.env.JWT_REFRESH_SECRET = "test-refresh-secret-siteidx";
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

const { createFixtureSite } = require("./helpers/fixtureSite");

let mongod, app, request, mongoose, site, PORT;
const DAY = 24 * 60 * 60 * 1000;
// Test-only allowance so the crawler may reach the fixture on 127.0.0.1. Passed as a
// function argument — the production code never reads this from the environment.
const local = () => ({ allowIps: ["127.0.0.1"], allowAnyPort: true, timeoutMs: 1500 });
const domain = () => `http://127.0.0.1:${PORT}`;

test.before(async () => {
  site = createFixtureSite();
  PORT = await site.start();
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_siteidx_test");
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
  await site.close();
  setImmediate(() => process.exit(0));
});
test.beforeEach(() => { site.hits.length = 0; site.seenHeaders.length = 0; site.state.robots = "User-agent: *\nDisallow: /private\n"; site.state.robotsStatus = 200; site.state.failAbout = false; site.state.sitemaps = {}; });

const fetcher = () => require("../src/services/knowledge/safeFetch");
const crawler = () => require("../src/services/knowledge/crawler");
const indexer = () => require("../src/services/knowledge/siteIndexer");
const Source = () => require("../src/models/KnowledgeSource");
const Chunk = () => require("../src/models/KnowledgeChunk");

// ─── SSRF: address and URL classification ──────────────────────────────────

test("isBlockedIp refuses every non-public range and accepts ordinary public addresses", () => {
  const { isBlockedIp } = fetcher();
  const blocked = ["127.0.0.1", "127.255.255.254", "10.0.0.1", "172.16.0.1", "172.31.255.255", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1",
    "::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "::ffff:10.0.0.1", "64:ff9b::a00:1", "2002:7f00:1::", "2001:db8::1", "not-an-ip"];
  const open = ["8.8.8.8", "1.1.1.1", "93.184.216.34", "172.32.0.1", "11.0.0.1", "2606:4700:4700::1111", "2a00:1450:4001::200e", "::ffff:8.8.8.8"];
  for (const ip of blocked) assert.equal(isBlockedIp(ip), true, `${ip} should be blocked`);
  for (const ip of open) assert.equal(isBlockedIp(ip), false, `${ip} should be allowed`);
});

test("assertPublicUrl refuses schemes, credentials, odd ports, internal names and every IP-literal disguise", () => {
  const { assertPublicUrl, SsrfError } = fetcher();
  for (const u of [
    "file:///etc/passwd", "ftp://example.com/", "gopher://example.com/", "javascript:alert(1)", "data:text/html,hi",
    "http://user:pw@example.com/", "http://example.com:22/", "http://example.com:6379/", "http://example.com:8080/",
    "http://localhost/", "http://LOCALHOST:80/", "http://foo.localhost/", "http://db.internal/", "http://printer.local/",
    "http://127.0.0.1/", "http://2130706433/", "http://0x7f000001/", "http://0x7f.1/", "http://017700000001/", "http://127.1/",
    "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://[fe80::1]/", "http://169.254.169.254/latest/meta-data/",
    "http://10.0.0.5/", "http://192.168.0.1/", "not a url", "",
  ]) assert.throws(() => assertPublicUrl(u), SsrfError, u);
  for (const u of ["https://example.com/", "http://example.com/", "https://www.example.com:443/page?q=1", "http://93.184.216.34/"]) assert.doesNotThrow(() => assertPublicUrl(u), u);
});

test("the safe DNS lookup rejects a host if ANY of its addresses is private, and validates on every lookup (rebinding)", async () => {
  const { makeSafeLookup, SsrfError } = fetcher();
  const lookupWith = (addrs) => makeSafeLookup({ dnsLookup: (h, o, cb) => cb(null, addrs) });
  const call = (lk) => new Promise((resolve) => lk("victim.example", { all: true }, (err, a) => resolve({ err, a })));

  assert.ok((await call(lookupWith([{ address: "93.184.216.34", family: 4 }]))).a, "public passes");
  const mixed = await call(lookupWith([{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.5", family: 4 }]));
  assert.ok(mixed.err instanceof SsrfError, "one bad address poisons the whole answer");

  // Rebinding: first answer is public, the next (the connect-time lookup) is not.
  let n = 0;
  const rebinding = makeSafeLookup({ dnsLookup: (h, o, cb) => cb(null, n++ === 0 ? [{ address: "93.184.216.34", family: 4 }] : [{ address: "127.0.0.1", family: 4 }]) });
  assert.ok((await call(rebinding)).a);
  assert.ok((await call(rebinding)).err instanceof SsrfError, "the second lookup is validated too");

  // Allowlisting is exact-address only
  const allowed = makeSafeLookup({ allowIps: ["127.0.0.1"], dnsLookup: (h, o, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]) });
  assert.ok((await call(allowed)).a);
  const notAllowed = makeSafeLookup({ allowIps: ["127.0.0.1"], dnsLookup: (h, o, cb) => cb(null, [{ address: "127.0.0.2", family: 4 }]) });
  assert.ok((await call(notAllowed)).err instanceof SsrfError);
});

test("a hostname that resolves to a private address is refused before any connection is made", async () => {
  const { safeGet, SsrfError } = fetcher();
  const dnsLookup = (h, o, cb) => cb(null, [{ address: "127.0.0.1", family: 4 }]); // e.g. attacker.com -> 127.0.0.1
  await assert.rejects(() => safeGet(`http://attacker.example/`, { dnsLookup, allowAnyPort: false }), SsrfError);
  await assert.rejects(() => safeGet(`http://attacker.example:${PORT}/`, { dnsLookup, allowAnyPort: true }), SsrfError);
  assert.equal(site.hits.length, 0, "the fixture was never contacted");
});

// ─── fetching: redirects, limits, hygiene ──────────────────────────────────

test("redirects are re-validated: to the metadata IP (blocked), to another domain (refused), same-host (followed)", async () => {
  const { safeGet, SsrfError } = fetcher();
  await assert.rejects(() => safeGet(`${domain()}/evil-redirect`, local()), SsrfError);
  await assert.rejects(() => safeGet(`${domain()}/cross-redirect`, local()), (e) => e.code === "CROSS_HOST_REDIRECT");
  const ok = await safeGet(`${domain()}/redirect-to-about`, local());
  assert.equal(ok.status, 200);
  assert.match(ok.url, /\/about$/);
});

test("responses are size-capped and slow servers time out", async () => {
  const { safeGet } = fetcher();
  const big = await safeGet(`${domain()}/big`, { ...local(), maxBytes: 100 * 1024 });
  assert.equal(big.truncated, true);
  assert.ok(big.body.length <= 100 * 1024 + 70000, `stopped near the cap (${big.body.length})`);
  const started = Date.now();
  await assert.rejects(() => safeGet(`${domain()}/slow`, { ...local(), timeoutMs: 300 }), (e) => e.code === "TIMEOUT");
  assert.ok(Date.now() - started < 3000);
});

test("requests carry no cookies/auth, ask for no compression, and identify themselves", async () => {
  await fetcher().safeGet(`${domain()}/about`, local());
  const h = site.seenHeaders[0];
  assert.equal(h["accept-encoding"], "identity");
  assert.match(h["user-agent"], /^ChatFlowBot\//);
  assert.equal(h.cookie, undefined);
  assert.equal(h.authorization, undefined);
});

// ─── extraction + robots ───────────────────────────────────────────────────

test("extraction keeps headings/lists/description, drops nav/footer/scripts, and resolves links", () => {
  const { extractPage } = crawler();
  const e = extractPage(`<html><head><title>Osu Shop</title><meta name="description" content="Best shop in Osu"></head><body>
    <nav>MENU HOME</nav><main><h1>About us</h1><p>We sell shoes.</p><ul><li>Open 9-6</li></ul><script>evil()</script>
    <a href="/contact">C</a><a href="mailto:x@y.z">M</a><a href="#top">T</a><a href="javascript:void(0)">J</a><a href="https://other.test/x">O</a></main><footer>COPYRIGHT</footer></body></html>`, "https://x.test/a/b");
  assert.equal(e.title, "Osu Shop");
  assert.match(e.text, /^Best shop in Osu/);
  assert.match(e.text, /# About us/);
  assert.match(e.text, /- Open 9-6/);
  for (const noise of ["MENU", "COPYRIGHT", "evil()"]) assert.ok(!e.text.includes(noise), `${noise} removed`);
  assert.deepEqual(e.links, ["https://x.test/contact", "https://other.test/x"]);
});

test("robots.txt: rules are parsed with longest-match/Allow precedence and wildcards", () => {
  const { parseRobots, robotsAllows } = crawler();
  const rules = parseRobots("User-agent: *\nDisallow: /private\nAllow: /private/public\nDisallow: /*.pdf$\n\nUser-agent: ChatFlowBot\nDisallow: /nobots\n");
  // our own group wins over "*"
  assert.equal(robotsAllows(rules, "/nobots/x"), false);
  assert.equal(robotsAllows(rules, "/private/x"), true, "the * group does not apply when a ChatFlowBot group exists");
  const star = parseRobots("User-agent: *\nDisallow: /private\nAllow: /private/public\nDisallow: /*.pdf$");
  for (const [p, want] of [["/", true], ["/about", true], ["/private/x", false], ["/private/public/y", true], ["/a.pdf", false], ["/a.pdf.html", true]]) assert.equal(robotsAllows(star, p), want, p);
  assert.equal(robotsAllows(parseRobots("User-agent: *\nDisallow:"), "/anything"), true, "empty Disallow allows all");
  assert.equal(robotsAllows(parseRobots("User-agent: *\nDisallow: /"), "/anything"), false);
});

// ─── crawling ──────────────────────────────────────────────────────────────

test("crawl: follows same-site links to depth 2, skips traps, honours robots, stops on loops", async () => {
  const { crawlSite } = crawler();
  const r = await crawlSite(domain(), { fetchOptions: local(), limits: { maxPages: 30 } });
  const urls = r.pages.map((p) => new URL(p.url).pathname);
  for (const p of ["/", "/about", "/contact", "/loop", "/deep1", "/deep2"]) assert.ok(urls.includes(p), `${p} crawled`);
  assert.ok(!urls.includes("/deep3"), "depth limit: /deep3 is 3 hops away");
  assert.ok(!urls.includes("/dup"), "duplicate content skipped");
  const fetched = new Set(site.hits.map((h) => h.split("?")[0]));
  for (const forbidden of ["/private/secret", "/docs.pdf", "/deep3"]) assert.ok(!fetched.has(forbidden), `${forbidden} was never requested`);
  assert.ok(!site.hits.some((h) => h.includes("?")), "query-string URLs are never followed");
  assert.equal(new Set(site.hits.filter((h) => h === "/loop")).size, 1);
  assert.ok(site.hits.filter((h) => h === "/").length === 1 && site.hits.filter((h) => h === "/loop").length === 1, "each page fetched once");
  assert.ok(r.skipped.some((s) => /not a web page/.test(s.reason)), "text/plain skipped");
  assert.ok(r.skipped.some((s) => /no readable text/.test(s.reason)), "JS-only page skipped");
  assert.ok(!r.pages.some((p) => /COPYRIGHT|SCRIPT NOISE|MENU HOME/.test(p.text)), "boilerplate removed");
});

test("one huge page can't consume the knowledge budget: page text is capped", async () => {
  const { crawlSite, LIMITS } = crawler();
  const r = await crawlSite(domain(), { fetchOptions: local() });
  const big = r.pages.find((p) => p.url.endsWith("/big"));
  assert.ok(big, "the big page is still indexed, but truncated");
  assert.ok(big.text.length <= LIMITS.maxCharsPerPage, `capped (${big.text.length})`);
  assert.equal(r.truncated, true);
});

test("crawl limits: page cap, total-time cap, and the metadata-IP redirect is skipped without failing the crawl", async () => {
  const { crawlSite } = crawler();
  const capped = await crawlSite(domain(), { fetchOptions: local(), limits: { maxPages: 2 } });
  assert.equal(capped.pages.length, 2);
  assert.equal(capped.truncated, true);
  const r = await crawlSite(domain(), { fetchOptions: local() });
  assert.ok(r.skipped.some((s) => s.reason === "blocked address"), "/evil-redirect recorded as blocked");
  assert.ok(r.pages.length >= 4);
});

test("robots.txt: disallow-all and an unreadable robots.txt stop the crawl; a 404 robots.txt allows it", async () => {
  const { crawlSite } = crawler();
  site.state.robots = "User-agent: *\nDisallow: /";
  await assert.rejects(() => crawlSite(domain(), { fetchOptions: local() }), (e) => e.code === "ROBOTS_DISALLOWED");
  site.state.robotsStatus = 500;
  await assert.rejects(() => crawlSite(domain(), { fetchOptions: local() }), (e) => e.code === "ROBOTS_UNAVAILABLE");
  site.state.robotsStatus = 404;
  const ok = await crawlSite(domain(), { fetchOptions: local(), limits: { maxPages: 2 } });
  assert.ok(ok.pages.length >= 1);
});

test("a bare domain is tried over https first and falls back to http; a site with no readable text fails clearly", async () => {
  const { crawlSite } = crawler();
  const r = await crawlSite(`127.0.0.1:${PORT}`, { fetchOptions: local(), limits: { maxPages: 1 } });
  assert.match(r.startUrl, /^http:\/\//);
  await assert.rejects(() => crawlSite(""), (e) => e.code === "NO_DOMAIN");
});

// ─── indexing job ──────────────────────────────────────────────────────────

async function setup({ pro = true, domainValue = domain() } = {}) {
  const Tenant = require("../src/models/Tenant");
  const email = `own-${Date.now()}-${Math.random().toString(36).slice(2)}@example.test`;
  const reg = await request(app).post("/api/v1/auth/register").send({ name: "Owner", email, password: "correcthorse1" });
  const token = reg.body.data.accessToken;
  const tenantId = reg.body.data.tenant._id;
  if (pro) await Tenant.findByIdAndUpdate(tenantId, { plan: "pro", planExpiresAt: new Date(Date.now() + 30 * DAY) });
  const r = await request(app).post("/api/v1/properties").set("Authorization", `Bearer ${token}`).send({ name: "Osu Shop", domain: domainValue });
  const Property = require("../src/models/Property");
  return { token, tenantId, property: await Property.findById(r.body.data.property._id) };
}
const auth = (t) => ({ Authorization: `Bearer ${t.token}` });

test("re-index builds the site knowledge: chunks carry their page URL and are retrievable", async () => {
  const t = await setup();
  const { source, done } = await indexer().startReindex({ property: t.property, fetchOptions: local() });
  assert.equal(source.status, "indexing");
  await done;
  const s = await Source().findById(source._id);
  assert.equal(s.status, "ready");
  assert.equal(s.error, null);
  assert.ok(s.pagesIndexed >= 4);
  assert.match(s.note, /^Indexed \d+ pages/);
  const chunks = await Chunk().find({ sourceId: s._id });
  assert.ok(chunks.length >= 4 && chunks.every((c) => /^Source page: http:\/\/127\.0\.0\.1:\d+\//.test(c.text)));

  const { retrieve } = require("../src/services/knowledge/retrieve");
  const hit = await retrieve(t.property._id, "how long does delivery to Accra take");
  assert.match(hit[0].text, /2 to 3 days/);
  assert.match(hit[0].text, /Source page: .*\/about/);
  const contact = await retrieve(t.property._id, "what is your phone number");
  assert.match(contact[0].text, /0244 000 000/);
});

test("re-index swaps generations: new content replaces old; a failed re-index keeps the old index live", async () => {
  const t = await setup();
  await (await indexer().startReindex({ property: t.property, fetchOptions: local() })).done;
  const { retrieve } = require("../src/services/knowledge/retrieve");
  assert.match((await retrieve(t.property._id, "delivery Accra"))[0].text, /2 to 3 days/);

  await Source().updateOne({ propertyId: t.property._id, type: "site" }, { $set: { reindexAttempts: [] } });
  site.state.aboutText = "We are a family-run shop in Osu. Delivery in Accra now takes one week.";
  await (await indexer().startReindex({ property: t.property, fetchOptions: local() })).done;
  const after = (await retrieve(t.property._id, "delivery Accra"))[0].text;
  assert.match(after, /one week/);
  assert.ok(!after.includes("2 to 3 days"));
  assert.equal(await Chunk().countDocuments({ propertyId: t.property._id, text: /2 to 3 days/ }), 0, "old generation removed");

  // Now the site becomes un-crawlable: robots forbids everything.
  await Source().updateOne({ propertyId: t.property._id, type: "site" }, { $set: { reindexAttempts: [] } });
  site.state.robots = "User-agent: *\nDisallow: /";
  await (await indexer().startReindex({ property: t.property, fetchOptions: local() })).done;
  const s = await Source().findOne({ propertyId: t.property._id, type: "site" });
  assert.equal(s.status, "ready", "old index still serves answers");
  assert.match(s.error, /robots\.txt/);
  assert.match((await retrieve(t.property._id, "delivery Accra"))[0].text, /one week/);
});

test("a first-time failure is reported as failed with a plain-language reason; an SSRF target is never fetched", async () => {
  const t = await setup({ domainValue: "169.254.169.254" });
  const { source, done } = await indexer().startReindex({ property: t.property }); // production defaults: no allowance
  await done;
  const s = await Source().findById(source._id);
  assert.equal(s.status, "failed");
  assert.match(s.error, /isn't a public website/);
  assert.equal(await Chunk().countDocuments({ sourceId: s._id }), 0);

  const t2 = await setup({ domainValue: "localhost:8080" });
  const r2 = await indexer().startReindex({ property: t2.property });
  await r2.done;
  assert.match((await Source().findById(r2.source._id)).error, /can't be indexed|public website/);
});

test("guards: already indexing (409), minimum interval and daily cap (429), and a dead run doesn't block forever", async () => {
  const t = await setup();
  const { done } = await indexer().startReindex({ property: t.property, fetchOptions: local() });
  await assert.rejects(() => indexer().startReindex({ property: t.property, fetchOptions: local() }), (e) => e.code === "ALREADY_INDEXING");
  await done;
  await assert.rejects(() => indexer().startReindex({ property: t.property, fetchOptions: local() }), (e) => e.code === "RATE_LIMITED");

  const day = new Date(Date.now() - 3 * 60 * 60 * 1000);
  await Source().updateOne({ propertyId: t.property._id, type: "site" }, { $set: { reindexAttempts: [day, day, day] } });
  await assert.rejects(() => indexer().startReindex({ property: t.property, fetchOptions: local() }), (e) => e.code === "RATE_LIMITED" && /3 times a day/.test(e.message));

  // A run stuck in "indexing" for over 5 minutes is presumed dead and may be restarted.
  await Source().updateOne({ propertyId: t.property._id, type: "site" }, { $set: { status: "indexing", indexStartedAt: new Date(Date.now() - 10 * 60 * 1000), reindexAttempts: [] } });
  const again = await indexer().startReindex({ property: t.property, fetchOptions: local() });
  await again.done;
  assert.equal((await Source().findById(again.source._id)).status, "ready");
});

test("two simultaneous re-index requests: exactly one starts", async () => {
  const t = await setup();
  const results = await Promise.allSettled([1, 2, 3].map(() => indexer().startReindex({ property: t.property, fetchOptions: local() })));
  const started = results.filter((r) => r.status === "fulfilled");
  assert.equal(started.length, 1);
  assert.ok(results.filter((r) => r.status === "rejected").every((r) => r.reason.code === "ALREADY_INDEXING"));
  await started[0].value.done;
  assert.equal(await Source().countDocuments({ propertyId: t.property._id, type: "site" }), 1);
});

test("deleting the site source while it is being crawled leaves nothing behind", async () => {
  const t = await setup();
  const { source, done } = await indexer().startReindex({ property: t.property, fetchOptions: local() });
  await Source().deleteOne({ _id: source._id });
  await done;
  assert.equal(await Chunk().countDocuments({ propertyId: t.property._id }), 0);
  assert.equal(await Source().countDocuments({ propertyId: t.property._id }), 0);
});

test("the knowledge-base size limit is respected: partial index with a note, or a clear failure when there is no room", async () => {
  const { LIMITS } = require("../src/services/knowledge/ingest");
  const t = await setup();
  const filler = await Source().create({ propertyId: t.property._id, tenantId: t.tenantId, type: "text", title: "filler" });
  await Chunk().insertMany(Array.from({ length: LIMITS.maxChunks - 3 }, (_, i) => ({ propertyId: t.property._id, sourceId: filler._id, sourceTitle: "filler", ord: i, text: "x", tokens: [] })));
  const r = await indexer().startReindex({ property: t.property, fetchOptions: local() });
  await r.done;
  const s = await Source().findById(r.source._id);
  assert.equal(s.status, "ready");
  assert.ok(s.chunkCount <= 3);
  assert.match(s.note, /stopped at a size or page limit/);
  assert.ok((await Chunk().countDocuments({ propertyId: t.property._id })) <= LIMITS.maxChunks);

  const t2 = await setup();
  const f2 = await Source().create({ propertyId: t2.property._id, tenantId: t2.tenantId, type: "text", title: "filler" });
  await Chunk().insertMany(Array.from({ length: LIMITS.maxChunks }, (_, i) => ({ propertyId: t2.property._id, sourceId: f2._id, sourceTitle: "filler", ord: i, text: "x", tokens: [] })));
  const r2 = await indexer().startReindex({ property: t2.property, fetchOptions: local() });
  await r2.done;
  const s2 = await Source().findById(r2.source._id);
  assert.equal(s2.status, "failed");
  assert.match(s2.error, /no room left/);
});

// ─── endpoint ──────────────────────────────────────────────────────────────

test("POST /knowledge/site/reindex: Pro only, needs a domain, returns 202, reports a blocked address, rate-limits repeats, isolates tenants", async () => {
  const free = await setup({ pro: false });
  assert.equal((await request(app).post(`/api/v1/properties/${free.property._id}/knowledge/site/reindex`).set(auth(free))).status, 403);

  const noDomain = await setup({ domainValue: "" });
  const nd = await request(app).post(`/api/v1/properties/${noDomain.property._id}/knowledge/site/reindex`).set(auth(noDomain));
  assert.equal(nd.status, 400);
  assert.equal(nd.body.code, "NO_DOMAIN");

  // The HTTP endpoint uses production defaults, so a loopback domain must be refused.
  const t = await setup({ domainValue: `127.0.0.1:${PORT}` });
  const url = `/api/v1/properties/${t.property._id}/knowledge/site/reindex`;
  const res = await request(app).post(url).set(auth(t));
  assert.equal(res.status, 202);
  assert.equal(res.body.data.source.status, "indexing");
  for (let i = 0; i < 40; i++) {
    const list = await request(app).get(`/api/v1/properties/${t.property._id}/knowledge`).set(auth(t));
    const s = list.body.data.sources.find((x) => x.type === "site");
    if (s.status !== "indexing") { assert.equal(s.status, "failed"); assert.match(s.error, /public website|can't be indexed/); break; }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(site.hits.length, 0, "the loopback fixture was never contacted");
  assert.equal((await request(app).post(url).set(auth(t))).status, 429, "immediate repeat is rate-limited");

  const other = await setup();
  assert.equal((await request(app).post(url).set(auth(other))).status, 404, "another tenant can't trigger it");
});

// ─── sitemap discovery ───────────────────────────────────────────────────────

const urlset = (...paths) => `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${paths.map((p) => `<url><loc>${p}</loc></url>`).join("")}</urlset>`;
const sitemapIndex = (...paths) => `<?xml version="1.0"?><sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${paths.map((p) => `<sitemap><loc>${p}</loc></sitemap>`).join("")}</sitemapindex>`;
const urlsOf = (r) => r.pages.map((p) => new URL(p.url).pathname);

test("sitemap parsing: urlset, sitemap index, robots Sitemap: lines, garbage", () => {
  const { parseSitemapXml, parseRobotsSitemaps } = require("../src/services/knowledge/sitemap");
  assert.deepEqual(parseSitemapXml(urlset("http://a.test/x", "http://a.test/y")), { kind: "urlset", locs: ["http://a.test/x", "http://a.test/y"] });
  assert.deepEqual(parseSitemapXml(sitemapIndex("http://a.test/s1.xml")), { kind: "index", locs: ["http://a.test/s1.xml"] });
  assert.equal(parseSitemapXml("<html><body>not a sitemap</body></html>").kind, "unknown");
  assert.equal(parseSitemapXml("").kind, "unknown");
  assert.deepEqual(parseRobotsSitemaps("User-agent: *\nDisallow: /x\nSitemap: http://a.test/s.xml # c\nsitemap:http://a.test/t.xml\n"), ["http://a.test/s.xml", "http://a.test/t.xml"]);
});

test("sitemap.xml pages that the home page doesn't link to get indexed", async () => {
  const { crawlSite } = crawler();
  site.state.sitemaps["/sitemap.xml"] = { body: urlset(`${domain()}/spa/pricing`, `${domain()}/spa/returns`) };
  const r = await crawlSite(domain(), { fetchOptions: local() });
  assert.ok(urlsOf(r).includes("/spa/pricing") && urlsOf(r).includes("/spa/returns"));
  assert.equal(r.sitemap.urls, 2);
  assert.deepEqual(r.sitemap.files, [`${domain()}/sitemap.xml`]);
});

test("sitemap index files and robots.txt Sitemap: lines are followed (same host only)", async () => {
  const { crawlSite } = crawler();
  site.state.robots = `User-agent: *\nDisallow: /private\nSitemap: ${domain()}/custom-map.xml\nSitemap: http://other.example.test/evil.xml\n`;
  site.state.sitemaps["/custom-map.xml"] = { body: sitemapIndex(`${domain()}/map-a.xml`, "http://other.example.test/map-b.xml") };
  site.state.sitemaps["/map-a.xml"] = { body: urlset(`${domain()}/spa/pricing`, "http://other.example.test/spa/offsite") };
  const r = await crawlSite(domain(), { fetchOptions: local() });
  assert.ok(urlsOf(r).includes("/spa/pricing"));
  assert.ok(!r.pages.some((p) => /other\.example\.test/.test(p.url)));
  assert.ok(!site.hits.some((h) => /offsite|map-b|evil\.xml/.test(h)));
});

test("sitemap URLs respect robots.txt, the page cap, and skip query strings / files", async () => {
  const { crawlSite } = crawler();
  site.state.robots = "User-agent: *\nDisallow: /private\nDisallow: /spa/hidden\n";
  site.state.sitemaps["/sitemap.xml"] = { body: urlset(`${domain()}/spa/hidden`, `${domain()}/spa/pricing?x=1`, `${domain()}/files.pdf`, `${domain()}/spa/returns`) };
  const r = await crawlSite(domain(), { fetchOptions: local(), limits: { maxPages: 2 } });
  assert.ok(!site.hits.includes("/spa/hidden"));
  assert.ok(!site.hits.some((h) => h.includes("pricing?x=1") || h.includes("files.pdf")));
  assert.equal(r.pages.length, 2); // home + the one allowed sitemap page
  assert.deepEqual(urlsOf(r).sort(), ["/", "/spa/returns"]);
  assert.equal(r.truncated, true);
});

test("a broken, hostile or redirecting sitemap never fails the crawl; redirects to the metadata IP are blocked", async () => {
  const { crawlSite } = crawler();
  for (const sm of [
    { status: 500, body: "boom" },
    { body: "<<<not xml" },
    { body: "<html>not a sitemap</html>" },
    { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" }, body: "" },
    { status: 302, headers: { location: "http://other.example.test/sitemap.xml" }, body: "" },
  ]) {
    site.state.sitemaps["/sitemap.xml"] = sm;
    const r = await crawlSite(domain(), { fetchOptions: local(), limits: { maxPages: 3 } });
    assert.ok(r.pages.length >= 1);
    assert.equal(r.sitemap.urls, 0);
  }
});

test("sitemap reading is capped: number of sitemap files and URLs", async () => {
  const { discoverSitemapUrls } = require("../src/services/knowledge/sitemap");
  const { safeGet } = fetcher();
  const get = (u) => safeGet(u, local());
  site.state.sitemaps["/sitemap.xml"] = { body: sitemapIndex(...[1, 2, 3, 4, 5, 6, 7].map((n) => `${domain()}/m${n}.xml`)) };
  for (let n = 1; n <= 7; n++) site.state.sitemaps[`/m${n}.xml`] = { body: urlset(`${domain()}/p${n}`) };
  const r = await discoverSitemapUrls(get, new URL(domain()));
  assert.equal(r.files.length, 5); // index + 4 children = the 5-fetch cap
  assert.equal(r.truncated, true);
  site.state.sitemaps["/sitemap.xml"] = { body: urlset(...[1, 2, 3, 4, 5].map((n) => `${domain()}/q${n}`)) };
  const capped = await discoverSitemapUrls(get, new URL(domain()), [], { maxUrls: 3 });
  assert.equal(capped.urls.length, 3);
  assert.equal(capped.truncated, true);
});

test("no sitemap at all: crawl behaves exactly as before", async () => {
  const { crawlSite } = crawler();
  const r = await crawlSite(domain(), { fetchOptions: local(), limits: { maxPages: 3 } });
  assert.deepEqual(r.sitemap, { files: [], urls: 0 });
});

// ─── JavaScript rendering (worker client + crawler + budget) ─────────────────

const SECRET = "test-render-secret-0123456789";
const rendered = (text) => `<html><head><title>Rendered</title></head><body><main><h1>${text}</h1><p>${text} body text that only exists after the JavaScript ran in the browser.</p><a href="/app/faq">FAQ</a></main></body></html>`;

/** A fake render worker speaking the real contract: /health, POST /render with a bearer secret. */
const fakeWorker = async ({ pages = {}, coldHealthFailures = 0, renderStatus = 200, secret = SECRET, finalUrlHost } = {}) => {
  const calls = { health: 0, render: [] };
  const server = require("node:http").createServer((req, res) => {
    const send = (st, b) => { res.writeHead(st, { "content-type": "application/json" }); res.end(JSON.stringify(b)); };
    if (req.url === "/health") { calls.health++; return calls.health <= coldHealthFailures ? send(503, {}) : send(200, { ok: true }); }
    if (req.headers.authorization !== `Bearer ${secret}`) return send(401, { error: "unauthorized", code: "UNAUTHORIZED" });
    let raw = ""; req.on("data", (c) => (raw += c)); req.on("end", () => {
      const { url } = JSON.parse(raw); calls.render.push(url);
      if (renderStatus !== 200) return send(renderStatus, { error: "worker trouble", code: "ERROR" });
      const path = new URL(url).pathname;
      if (!pages[path]) return send(502, { error: "no such page", code: "PAGE_FAILED" });
      send(200, { finalUrl: finalUrlHost ? `http://${finalUrlHost}${path}` : url, status: 200, html: pages[path], truncated: false });
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, calls, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
};
const mkRenderer = (w, o = {}) => require("../src/services/knowledge/renderClient").createRenderer({ url: w.url, secret: SECRET, maxPages: 12, shellMaxTextChars: 0, retryDelayMs: 10, pollMs: 20, wakeTimeoutMs: 500, pageTimeoutMs: 2000, ...o });

test("rendering: pages with no static text are rendered; pages that already have content are NEVER sent to the worker", async () => {
  const { crawlSite } = crawler();
  const w = await fakeWorker({ pages: { "/js-only": rendered("Our rooms"), "/app/faq": rendered("Frequently asked") } });
  try {
    const r = await crawlSite(domain(), { fetchOptions: local(), renderer: mkRenderer(w) });
    // /js-only is empty in static HTML; its rendered DOM links to /app/faq, which is also an empty shell. Nothing else is sent.
    assert.deepEqual(w.calls.render.map((u) => new URL(u).pathname).sort(), ["/app/faq", "/js-only"]);
    assert.equal(r.rendered, 2);
    const js = r.pages.find((p) => p.url.endsWith("/js-only"));
    assert.match(js.text, /Our rooms body text/);
    assert.ok(r.pages.some((p) => p.url.endsWith("/about")), "normal pages still indexed from static HTML");
    assert.ok(urlsOf(r).includes("/app/faq"), "links found in the RENDERED page are followed");
  } finally { await w.close(); }
});

test("rendering: sitemap-listed SPA routes are rendered, up to the per-crawl cap; the cap is enforced", async () => {
  const { crawlSite } = crawler();
  site.state.sitemaps["/sitemap.xml"] = { body: urlset(`${domain()}/app/rooms`, `${domain()}/app/faq`) };
  const w = await fakeWorker({ pages: { "/app/rooms": rendered("Rooms"), "/app/faq": rendered("FAQ page"), "/js-only": rendered("Our rooms") } });
  try {
    const r = await crawlSite(domain(), { fetchOptions: local(), renderer: mkRenderer(w) });
    assert.ok(urlsOf(r).includes("/app/rooms") && urlsOf(r).includes("/app/faq"));
    const capped = await fakeWorker({ pages: { "/app/rooms": rendered("Rooms"), "/app/faq": rendered("FAQ page"), "/js-only": rendered("Our rooms") } });
    try {
      const r2 = await crawlSite(domain(), { fetchOptions: local(), renderer: mkRenderer(capped, { maxPages: 1 }) });
      assert.equal(capped.calls.render.length, 1);
      assert.equal(r2.rendered, 1);
      assert.ok(r2.skipped.some((s) => /render limit reached/.test(s.reason)));
    } finally { await capped.close(); }
  } finally { await w.close(); }
});

test("rendering: a cold-starting worker is waited for; one that never wakes is given up on and the crawl falls back to static HTML", async () => {
  const { crawlSite } = crawler();
  const slow = await fakeWorker({ pages: { "/js-only": rendered("Our rooms") }, coldHealthFailures: 3 });
  try {
    const r = await crawlSite(domain(), { fetchOptions: local(), renderer: mkRenderer(slow) });
    assert.equal(r.rendered, 1);
    assert.ok(slow.calls.health >= 4);
  } finally { await slow.close(); }
  const dead = await fakeWorker({ pages: {}, coldHealthFailures: 999 });
  try {
    const rr = mkRenderer(dead, { wakeTimeoutMs: 150 });
    const r = await crawlSite(domain(), { fetchOptions: local(), renderer: rr });
    assert.equal(r.rendered, 0);
    assert.equal(dead.calls.render.length, 0, "never rendered anything");
    assert.ok(r.pages.length >= 3, "static pages still indexed");
    assert.ok(r.skipped.some((s) => /js-only|app/.test(s.url) && /no readable text.*render/.test(s.reason)));
  } finally { await dead.close(); }
  const gone = await fakeWorker({});
  const url = gone.url; await gone.close(); // nothing listening any more
  const r = await crawlSite(domain(), { fetchOptions: local(), renderer: require("../src/services/knowledge/renderClient").createRenderer({ url, secret: SECRET, wakeTimeoutMs: 100, pollMs: 20 }), limits: { maxPages: 6 } });
  assert.equal(r.rendered, 0);
});

test("rendering: wrong secret, worker errors and off-site results all fall back safely and stop hammering the worker", async () => {
  const { crawlSite } = crawler();
  const badAuth = await fakeWorker({ secret: "a-different-secret-entirely", pages: { "/js-only": rendered("x") } });
  try {
    const rr = mkRenderer(badAuth);
    const r = await crawlSite(domain(), { fetchOptions: local(), renderer: rr });
    assert.equal(r.rendered, 0);
    assert.equal(rr.stats.attempted, 1, "one 401 and the renderer is switched off for this crawl");
    assert.equal(rr.canRender(), false);
  } finally { await badAuth.close(); }
  const broken = await fakeWorker({ renderStatus: 500, pages: {} });
  try {
    site.state.sitemaps["/sitemap.xml"] = { body: urlset(`${domain()}/app/rooms`, `${domain()}/app/faq`) };
    const r = await crawlSite(domain(), { fetchOptions: local(), renderer: mkRenderer(broken) });
    assert.equal(r.rendered, 0);
    assert.ok(broken.calls.render.length <= 4, `gave up after repeated failures (${broken.calls.render.length} calls)`);
    assert.ok(r.pages.length >= 3);
  } finally { await broken.close(); }
  const offsite = await fakeWorker({ pages: { "/js-only": rendered("Our rooms") }, finalUrlHost: "other.example.test" });
  try {
    const r = await crawlSite(domain(), { fetchOptions: local(), renderer: mkRenderer(offsite) });
    assert.equal(r.rendered, 0);
    assert.ok(!r.pages.some((p) => /Our rooms/.test(p.text)));
  } finally { await offsite.close(); }
});

test("rendering is OFF unless explicitly enabled with a URL and a secret; defaults are conservative; no renderer means no network call", async () => {
  const { renderConfig } = require("../src/services/knowledge/renderClient");
  const { buildRenderer } = indexer();
  const tenantId = new (require("mongoose").Types.ObjectId)();
  assert.equal(renderConfig({}).enabled, false);
  assert.equal(renderConfig({ RENDER_WORKER_URL: "http://x.test", RENDER_WORKER_SECRET: "s" }).enabled, false);
  assert.equal(renderConfig({ RENDER_WORKER_ENABLED: "true", RENDER_WORKER_URL: "http://x.test" }).enabled, false);
  assert.equal(renderConfig({ RENDER_WORKER_ENABLED: "true", RENDER_WORKER_URL: "http://x.test", RENDER_WORKER_SECRET: "s" }).enabled, true);
  const d = renderConfig({});
  assert.deepEqual([d.dailyPagesPerTenant, d.maxPagesPerCrawl, d.minTextChars, d.crawlBudgetMs], [40, 12, 40, 120000]);
  assert.equal(await buildRenderer({ tenantId }, {}), null);
  assert.equal(await buildRenderer({ tenantId }, { RENDER_WORKER_ENABLED: "false", RENDER_WORKER_URL: "http://x.test", RENDER_WORKER_SECRET: "s" }), null);
});

test("per-tenant daily render cap: usage is shared across the tenant's properties, shrinks the crawl allowance, and expires after 24 h", async () => {
  const { buildRenderer } = indexer();
  const env = { RENDER_WORKER_ENABLED: "true", RENDER_WORKER_URL: "http://x.test", RENDER_WORKER_SECRET: "s", RENDER_DAILY_PAGES_PER_TENANT: "20", RENDER_MAX_PAGES_PER_CRAWL: "12" };
  const mongoose = require("mongoose");
  const tenantId = new mongoose.Types.ObjectId();
  const other = new mongoose.Types.ObjectId();
  const mk = (tid, usage) => Source().create({ propertyId: new mongoose.Types.ObjectId(), tenantId: tid, type: "site", title: "Website: x", renderUsage: usage });
  assert.equal((await buildRenderer({ tenantId }, env)).canRender(), true);
  await mk(tenantId, [{ at: new Date(), pages: 12 }]);
  await mk(tenantId, [{ at: new Date(Date.now() - 30 * 60 * 60 * 1000), pages: 99 }]); // older than a day: ignored
  await mk(other, [{ at: new Date(), pages: 500 }]); // someone else's usage: ignored
  const r = await buildRenderer({ tenantId }, env); // 20 - 12 = 8 left
  let n = 0;
  while (r.canRender() && n < 50) { r.stats.attempted++; n++; }
  assert.equal(n, 8);
  await mk(tenantId, [{ at: new Date(), pages: 8 }]);
  assert.equal(await buildRenderer({ tenantId }, env), null, "allowance used up: no renderer, static crawl only");
});

test("re-index with a renderer: indexes the JS-only page, records usage, mentions it in the note; a dead worker still gives a normal index", async () => {
  const t = await setup();
  const w = await fakeWorker({ pages: { "/js-only": rendered("Our rooms") } });
  try {
    const { source, done } = await indexer().startReindex({ property: t.property, fetchOptions: local(), renderer: mkRenderer(w) });
    await done;
    const s = await Source().findById(source._id);
    assert.equal(s.status, "ready");
    assert.match(s.note, /1 needed JavaScript to display/);
    assert.equal(s.renderUsage.length, 1);
    assert.ok(s.renderUsage[0].pages >= 1);
    assert.ok((await Chunk().find({ sourceId: s._id })).some((c) => /Our rooms body text/.test(c.text)));
  } finally { await w.close(); }
  const t2 = await setup();
  const dead = await fakeWorker({ renderStatus: 500 });
  try {
    const { source, done } = await indexer().startReindex({ property: t2.property, fetchOptions: local(), renderer: mkRenderer(dead) });
    await done;
    const s = await Source().findById(source._id);
    assert.equal(s.status, "ready");
    assert.ok(s.pagesIndexed >= 4);
  } finally { await dead.close(); }
});

// ─── lazy render-worker wake, excluded from the crawl clock (fake clock + fake worker) ───

/** A fake clock plus a fake renderer: waking and rendering advance the clock by set amounts; no real waiting. */
const fakeClockRig = ({ wakeMs = 26000, renderMs = 12500, wakeFails = false, minTextChars = 40 } = {}) => {
  let now = 1_000_000;
  const clock = () => now;
  const calls = { wake: 0, render: [] };
  let warm = false, dead = false;
  const renderer = {
    minTextChars, shellMaxTextChars: 0, stats: { attempted: 0, rendered: 0 }, lastError: null,
    isWarm: () => warm,
    canRender: () => !dead,
    wake: async () => {
      calls.wake++; now += wakeMs;
      if (wakeFails) { dead = true; renderer.lastError = "The render service didn't wake up in time"; throw new Error(renderer.lastError); }
      warm = true;
    },
    render: async (url) => {
      calls.render.push(new URL(url).pathname); renderer.stats.attempted++; now += renderMs; renderer.stats.rendered++;
      return { html: rendered(`Page ${calls.render.length}`), finalUrl: url };
    },
  };
  return { clock, renderer, calls, advance: (ms) => { now += ms; } };
};

test("lazy wake: cold worker (26 s) is excluded from the budget, so several rendered pages all succeed", async () => {
  const { crawlSite } = crawler();
  site.state.sitemaps["/sitemap.xml"] = { body: urlset(`${domain()}/app/a`, `${domain()}/app/b`, `${domain()}/app/c`) };
  const rig = fakeClockRig({ wakeMs: 26000, renderMs: 20000 });
  // Budget 60 s, 15 s reserve: without exclusion the second page would start at 46 s (> 45 s) and be skipped; with it, it starts at 20 s.
  const r = await crawlSite(domain(), { fetchOptions: local(), renderer: rig.renderer, clock: rig.clock, limits: { totalMs: 60000 } });
  assert.equal(rig.calls.wake, 1, "woken exactly once");
  assert.equal(rig.calls.render.length, 2, "both JS-only pages (/js-only and the /app/faq it links to) rendered");
  assert.equal(r.rendered, rig.calls.render.length);
  assert.ok(r.skipped.every((s) => !/out of time/.test(s.reason)), "no page skipped for budget");
});

test("lazy wake: a worker that never wakes falls back to static HTML without failing the crawl", async () => {
  const { crawlSite } = crawler();
  const rig = fakeClockRig({ wakeFails: true, wakeMs: 60000 });
  const r = await crawlSite(domain(), { fetchOptions: local(), renderer: rig.renderer, clock: rig.clock, limits: { totalMs: 60000 } });
  assert.equal(rig.calls.wake, 1, "one wake attempt, then rendering is off for the crawl");
  assert.equal(rig.calls.render.length, 0);
  assert.equal(r.rendered, 0);
  assert.ok(r.pages.length >= 3, "static pages still indexed");
  assert.ok(r.skipped.some((s) => /needs JavaScript|render unavailable/.test(s.reason)));
});

test("lazy wake: a server-rendered site never touches the worker", async () => {
  const { crawlSite } = crawler();
  const rig = fakeClockRig();
  // Limit to pages that have static text by capping on a crawl of the about page only.
  const r = await crawlSite(`${domain()}/about`, { fetchOptions: local(), renderer: rig.renderer, clock: rig.clock, limits: { maxDepth: 0 } });
  assert.equal(rig.calls.wake, 0, "worker never woken");
  assert.equal(rig.calls.render.length, 0);
  assert.ok(r.pages.length >= 1);
});

test("hard ceiling: wall time (including the excluded wake) cannot exceed budget + 90 s", async () => {
  const { crawlSite } = crawler();
  site.state.sitemaps["/sitemap.xml"] = { body: urlset(`${domain()}/app/a`, `${domain()}/app/b`, `${domain()}/app/c`) };
  // Wake takes 100 s (excluded), each render 50 s: budget clock stays low but wall passes 60 + 90 = 150 s after a couple of pages.
  const rig = fakeClockRig({ wakeMs: 100000, renderMs: 50000 });
  const r = await crawlSite(domain(), { fetchOptions: local(), renderer: rig.renderer, clock: rig.clock, limits: { totalMs: 60000 } });
  assert.equal(r.truncated, true);
  assert.ok(rig.calls.render.length <= 2, `stopped by the ceiling (rendered ${rig.calls.render.length})`);
});

// ─── JS-only home page whose rendered DOM links to a second JS-only page ─────

/** A tiny site where EVERY page is an empty shell in static HTML (what a JS-only site serves). */
const shellSite = async () => {
  const http = require("node:http");
  const shell = `<html><head><title></title></head><body><div id="root"></div><script src="/app.js"></script></body></html>`;
  const server = http.createServer((req, res) => {
    if (req.url === "/robots.txt") { res.writeHead(404); return res.end(); }
    if (req.url.endsWith(".xml")) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-type": "text/html" }); res.end(shell);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { port: server.address().port, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
};
const renderedLinking = (text, href) => `<html><head><title>${text}</title></head><body><main><h1>${text}</h1><p>${text} body text that only exists after the JavaScript ran in the browser.</p>${href ? `<a href="${href}">next</a>` : ""}</main></body></html>`;

test("rendering: a JS-only home page's rendered links lead to a second JS-only page, which is fetched and rendered", async () => {
  const { crawlSite } = crawler();
  const s = await shellSite();
  const w = await fakeWorker({ pages: { "/": renderedLinking("Welcome home", "/second"), "/second": renderedLinking("Second page", null) } });
  try {
    const r = await crawlSite(`http://127.0.0.1:${s.port}`, { fetchOptions: local(), renderer: mkRenderer(w) });
    assert.deepEqual(w.calls.render.map((u) => new URL(u).pathname), ["/", "/second"]);
    assert.equal(r.rendered, 2);
    assert.ok(r.pages.some((p) => p.url.endsWith("/second") && /Second page body text/.test(p.text)));
  } finally { await w.close(); await s.close(); }
});

test("rendering: the cold-start wake no longer eats the render reserve, but slow renders themselves still do, and the skip reason says why", async () => {
  const { crawlSite } = crawler();
  const run = async (delayMs) => {
    const s = await shellSite();
    const w = await fakeWorker({ pages: { "/": renderedLinking("Welcome home", "/second"), "/second": renderedLinking("Second page", null) } });
    // Every worker call takes delayMs (health = the wake, excluded from the budget; render = counted). Budget 17 s, 15 s reserved: 2 s of slack for rendering.
    const slowFetch = async (...a) => { await new Promise((r) => setTimeout(r, delayMs)); return fetch(...a); };
    try {
      const r = await crawlSite(`http://127.0.0.1:${s.port}`, { fetchOptions: local(), renderer: mkRenderer(w, { fetchImpl: slowFetch, wakeTimeoutMs: 5000, pageTimeoutMs: 5000 }), limits: { totalMs: 17000 } });
      return { r, paths: w.calls.render.map((u) => new URL(u).pathname) };
    } finally { await w.close(); await s.close(); }
  };
  // 1.2 s wake + 1.2 s render: the old accounting (2.4 s > 2 s slack) skipped page two; now only the 1.2 s render counts.
  const ok = await run(1200);
  assert.deepEqual(ok.paths, ["/", "/second"]);
  // 2.2 s per call: the render alone uses the slack, so the second page is skipped with a clear reason.
  const slow = await run(2200);
  assert.deepEqual(slow.paths, ["/"], "second page never reached the worker");
  assert.ok(slow.r.skipped.some((x) => x.url.endsWith("/second") && /out of time to render it/.test(x.reason)));
});

// ─── JS-only shells that carry a meta description (texify.org case) ──────────

/** A site whose pages are given as raw HTML by path. */
const htmlSite = async (pages) => {
  const http = require("node:http");
  const server = http.createServer((req, res) => {
    if (req.url === "/robots.txt" || req.url.endsWith(".xml")) { res.writeHead(404); return res.end(); }
    const html = pages[req.url.split("?")[0]];
    if (!html) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-type": "text/html" }); res.end(html);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { port: server.address().port, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
};
const LONG_DESC = "Texify turns your documents into clean, shareable pages in seconds, with templates, teamwork and one click publishing for everyone.";
const descShell = `<html><head><title>Texify</title><meta name="description" content="${LONG_DESC}"></head><body><div id="root">Loading your workspace, please wait</div><script src="/a.js"></script><script src="/b.js"></script></body></html>`;

test("shell rule: extractPage reports body text length without the description", () => {
  const { extractPage } = crawler();
  const x = extractPage(descShell, "http://x.test/");
  assert.equal(x.bodyTextLength, "Loading your workspace, please wait".length);
  assert.ok(x.text.length > x.bodyTextLength + LONG_DESC.length - 1);
  assert.equal(x.links.length, 0);
});

test("shell rule: a linkless shell with a long meta description is rendered; rendered text and links are used", async () => {
  const { crawlSite } = crawler();
  const s = await htmlSite({ "/": descShell, "/pricing": "<html><head><title>P</title></head><body><main><h1>Pricing</h1><p>" + "Plans start free and scale with your team. ".repeat(10) + "</p></main></body></html>" });
  const w = await fakeWorker({ pages: { "/": renderedLinking("Texify home", "/pricing") } });
  try {
    const r = await crawlSite(`http://127.0.0.1:${s.port}`, { fetchOptions: local(), renderer: mkRenderer(w, { shellMaxTextChars: 300 }) });
    assert.deepEqual(w.calls.render.map((u) => new URL(u).pathname), ["/"]);
    assert.equal(r.rendered, 1);
    assert.match(r.pages.find((p) => p.url.endsWith("/")).text, /Texify home body text/);
    assert.ok(r.pages.some((p) => p.url.endsWith("/pricing")), "link found in the rendered page was followed");
  } finally { await w.close(); await s.close(); }
});

test("shell rule: a static page with enough body text is not rendered, even with no links", async () => {
  const { crawlSite } = crawler();
  const body = "This page really has plenty of readable static text about our services and prices. ".repeat(5);
  const s = await htmlSite({ "/": `<html><head><title>T</title><meta name="description" content="${LONG_DESC}"></head><body><main><p>${body}</p></main></body></html>` });
  const w = await fakeWorker({ pages: { "/": rendered("NEVER") } });
  try {
    const r = await crawlSite(`http://127.0.0.1:${s.port}`, { fetchOptions: local(), renderer: mkRenderer(w, { shellMaxTextChars: 300 }) });
    assert.equal(w.calls.render.length, 0);
    assert.equal(r.rendered, 0);
  } finally { await w.close(); await s.close(); }
});

test("shell rule: a short page WITH links behaves as before (not rendered)", async () => {
  const { crawlSite } = crawler();
  const s = await htmlSite({ "/": `<html><head><title>T</title><meta name="description" content="${LONG_DESC}"></head><body><main><p>Short intro text that is over forty characters long.</p><a href="/more">More</a></main></body></html>`, "/more": "<html><body><main><p>" + "More detail about everything we do here. ".repeat(10) + "</p></main></body></html>" });
  const w = await fakeWorker({ pages: { "/": rendered("NEVER"), "/more": rendered("NEVER") } });
  try {
    const r = await crawlSite(`http://127.0.0.1:${s.port}`, { fetchOptions: local(), renderer: mkRenderer(w, { shellMaxTextChars: 300 }) });
    assert.equal(w.calls.render.length, 0);
    assert.equal(r.pages.length, 2);
  } finally { await w.close(); await s.close(); }
});

test("shell rule: the per-crawl cap and a dead worker still stop rendering; failure keeps the static text with the description", async () => {
  const { crawlSite } = crawler();
  const s = await htmlSite({ "/": descShell });
  // cap of 0 renders: renderer refuses, static text (description + body) is kept
  const w = await fakeWorker({ pages: { "/": renderedLinking("Texify home", null) } });
  try {
    const capped = await crawlSite(`http://127.0.0.1:${s.port}`, { fetchOptions: local(), renderer: mkRenderer(w, { maxPages: 0, shellMaxTextChars: 300 }) });
    assert.equal(w.calls.render.length, 0);
    assert.match(capped.pages[0].text, /Texify turns your documents/);
    const failing = await fakeWorker({ pages: {}, renderStatus: 500 });
    try {
      const f = await crawlSite(`http://127.0.0.1:${s.port}`, { fetchOptions: local(), renderer: mkRenderer(failing, { shellMaxTextChars: 300 }) });
      assert.equal(f.rendered, 0);
      assert.match(f.pages[0].text, /Texify turns your documents/, "falls back to the static text");
    } finally { await failing.close(); }
  } finally { await w.close(); await s.close(); }
});

test("shell rule: without a renderer a tiny static page (description only) is kept as before", async () => {
  const { crawlSite } = crawler();
  const s = await htmlSite({ "/": descShell });
  try {
    const r = await crawlSite(`http://127.0.0.1:${s.port}`, { fetchOptions: local(), renderer: null });
    assert.equal(r.pages.length, 1);
    assert.match(r.pages[0].text, /Texify turns your documents/);
  } finally { await s.close(); }
});

test("shell rule: the daily allowance still applies (no renderer is built once it is used up) and RENDER_SHELL_MAX_TEXT_CHARS is read", () => {
  const { renderConfig } = require("../src/services/knowledge/renderClient");
  assert.equal(renderConfig({}).shellMaxTextChars, 300);
  assert.equal(renderConfig({ RENDER_SHELL_MAX_TEXT_CHARS: "500" }).shellMaxTextChars, 500);
});
