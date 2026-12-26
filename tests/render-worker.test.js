/**
 * Render worker (AI plan A2, rendering phase): HTTP auth, the SSRF proxy that Chromium is forced
 * through, request filtering, robots re-check, queue/timeouts/recycling. Uses a FAKE browser and
 * the local fixture site, so no Chromium and no database are needed.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const net = require("node:net");
const { createFixtureSite } = require("./helpers/fixtureSite");
const { createServer, authOk } = require("../render-worker/src/server");
const { createProxy } = require("../render-worker/src/proxy");
const { createRenderService, allowRequest } = require("../render-worker/src/renderer");
const { chromiumArgs } = require("../render-worker/src/launch");

let site, PORT;
const guard = () => ({ allowIps: ["127.0.0.1"], allowAnyPort: true });
test.before(async () => { site = createFixtureSite(); PORT = await site.start(); });
test.after(async () => { await site.close(); });
test.beforeEach(() => { site.hits.length = 0; site.state.robots = "User-agent: *\nDisallow: /private\n"; site.state.robotsStatus = 200; });

const listen = (server) => new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));
const post = (port, path, { token, body } = {}) => new Promise((resolve, reject) => {
  const data = body === undefined ? "" : typeof body === "string" ? body : JSON.stringify(body);
  const req = http.request({ host: "127.0.0.1", port, path, method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) } }, (res) => {
    let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(b); } catch { return null; } })() }));
  });
  req.on("error", reject); req.end(data);
});

// ─── HTTP API ────────────────────────────────────────────────────────────────

test("worker API: needs a strong secret, /health is open, /render needs the bearer token and a url", async () => {
  assert.throws(() => createServer({ secret: "", service: {} }));
  assert.throws(() => createServer({ secret: "short", service: {} }));
  const SECRET = "s3cret-s3cret-s3cret";
  const calls = [];
  const server = createServer({ secret: SECRET, service: { render: async (u) => { calls.push(u); return { finalUrl: u, status: 200, html: "<p>hi</p>", truncated: false }; } } });
  const port = await listen(server);
  try {
    const h = await new Promise((r) => http.get({ host: "127.0.0.1", port, path: "/health" }, (res) => { let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => r({ s: res.statusCode, b })); }));
    assert.deepEqual([h.s, h.b], [200, '{"ok":true}']);
    assert.equal((await post(port, "/render", { body: { url: "http://a.test/" } })).status, 401);
    assert.equal((await post(port, "/render", { token: "wrong-wrong-wrong-wrong", body: { url: "http://a.test/" } })).status, 401);
    assert.equal((await post(port, "/render", { token: SECRET, body: "not json" })).status, 400);
    assert.equal((await post(port, "/render", { token: SECRET, body: {} })).status, 400);
    assert.equal((await post(port, "/render", { token: SECRET, body: "x".repeat(5000) })).status, 413);
    assert.equal(calls.length, 0, "nothing reached the renderer without valid auth and input");
    const ok = await post(port, "/render", { token: SECRET, body: { url: "http://a.test/" } });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.html, "<p>hi</p>");
    assert.equal((await post(port, "/other", { token: SECRET, body: {} })).status, 404);
    assert.ok(authOk("Bearer abc", "abc") && !authOk("Bearer abd", "abc") && !authOk("abc", "abc") && !authOk(undefined, "abc"));
  } finally { server.close(); }
});

test("service errors become JSON with their status and code", async () => {
  const server = createServer({ secret: "s3cret-s3cret-s3cret", service: { render: async () => { const e = new Error("nope"); e.status = 403; e.code = "ROBOTS_DISALLOWED"; throw e; } } });
  const port = await listen(server);
  try {
    const r = await post(port, "/render", { token: "s3cret-s3cret-s3cret", body: { url: "http://a.test/" } });
    assert.deepEqual([r.status, r.json.code], [403, "ROBOTS_DISALLOWED"]);
  } finally { server.close(); }
});

// ─── request filter ─────────────────────────────────────────────────────────

test("browser request filter: http(s) only, no images/media/fonts, main-frame navigation stays on the site", () => {
  const origin = new URL("https://shop.example.test/");
  const ok = (o) => allowRequest({ resourceType: "script", isMainFrameNavigation: false, ...o }, origin);
  assert.ok(ok({ url: "https://cdn.other.test/app.js" }));
  assert.ok(ok({ url: "https://www.shop.example.test/api", resourceType: "fetch" }));
  assert.ok(!ok({ url: "file:///etc/passwd" }) && !ok({ url: "data:text/html,hi" }) && !ok({ url: "ftp://a.test/x" }) && !ok({ url: "not a url" }));
  assert.ok(!ok({ url: "https://a.test/i.png", resourceType: "image" }) && !ok({ url: "https://a.test/f.woff", resourceType: "font" }) && !ok({ url: "https://a.test/v.mp4", resourceType: "media" }));
  assert.ok(ok({ url: "https://shop.example.test/about", resourceType: "document", isMainFrameNavigation: true }));
  assert.ok(!ok({ url: "https://evil.test/", resourceType: "document", isMainFrameNavigation: true }));
});

// ─── SSRF proxy ──────────────────────────────────────────────────────────────

const connectVia = (proxyPort, target) => new Promise((resolve) => {
  const s = net.connect(proxyPort, "127.0.0.1", () => s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
  let b = ""; s.on("data", (c) => { b += c; s.destroy(); }); s.on("close", () => resolve(b.split("\r\n")[0])); s.on("error", () => resolve("error"));
  setTimeout(() => { s.destroy(); }, 2000);
});
const getVia = (proxyPort, absoluteUrl) => new Promise((resolve, reject) => {
  http.get({ host: "127.0.0.1", port: proxyPort, path: absoluteUrl, headers: { host: new URL(absoluteUrl).host } }, (res) => {
    let b = ""; res.on("data", (c) => (b += c)); res.on("end", () => resolve({ status: res.statusCode, body: b }));
  }).on("error", reject);
});

test("proxy (production rules): refuses metadata IP, loopback, private ranges, internal names, odd ports and names that resolve privately", async () => {
  const proxy = createProxy({ guard: { dnsLookup: (host, o, cb) => cb(null, [{ address: host === "rebind.example.test" ? "10.0.0.5" : "93.184.216.34", family: 4 }]) } });
  const port = await proxy.listen();
  try {
    for (const target of ["169.254.169.254:443", "127.0.0.1:443", "localhost:443", "10.1.2.3:443", "[::1]:443", "db.internal:443", "93.184.216.34:22", "93.184.216.34:6379", "rebind.example.test:443"]) {
      assert.match(await connectVia(port, target), /403|502|error/, `CONNECT ${target} must be refused`);
    }
    for (const url of ["http://169.254.169.254/latest/meta-data/", `http://127.0.0.1:${PORT}/`, "http://rebind.example.test/"]) {
      const r = await getVia(port, url);
      assert.ok(r.status === 403 || r.status === 502, `GET ${url} must be refused (got ${r.status})`);
    }
    assert.equal(site.hits.length, 0, "the fixture on loopback was never reached");
  } finally { await proxy.close(); }
});

test("proxy: forwards plain http to a permitted public target, and caps total bytes", async () => {
  const proxy = createProxy({ guard: guard() });
  const port = await proxy.listen();
  try {
    const r = await getVia(port, `http://127.0.0.1:${PORT}/contact`);
    assert.equal(r.status, 200);
    assert.match(r.body, /Oxford Street/);
  } finally { await proxy.close(); }
  const tiny = createProxy({ guard: guard(), maxBytes: 1000 });
  const p2 = await tiny.listen();
  try {
    const res = await new Promise((resolve) => {
      const rq = http.get({ host: "127.0.0.1", port: p2, path: `http://127.0.0.1:${PORT}/big`, headers: { host: `127.0.0.1:${PORT}` } }, (r) => {
        let n = 0; r.on("data", (c) => (n += c.length)); r.on("close", () => resolve(n)); r.on("error", () => resolve(n));
      });
      rq.on("error", () => resolve(-1));
    });
    assert.ok(res < 100000, `a 3 MB page was cut off (got ${res} bytes)`);
  } finally { await tiny.close(); }
});

// ─── render service with a fake browser ──────────────────────────────────────

const fakeBrowser = (opts = {}) => {
  const log = { launches: 0, contexts: 0, closedContexts: 0, closedBrowsers: 0, routed: [] };
  const launch = async () => {
    log.launches++;
    return {
      isConnected: () => true,
      close: async () => { log.closedBrowsers++; },
      newContext: async (o) => {
        log.contexts++; log.lastContextOptions = o;
        const handlers = {};
        return {
          on: (ev, fn) => { handlers[ev] = fn; },
          route: async (_p, fn) => { log.router = fn; },
          close: async () => { log.closedContexts++; },
          newPage: async () => ({
            on: () => {}, mainFrame: () => "main", url: () => opts.finalUrl || "http://127.0.0.1:" + PORT + "/",
            goto: async () => { if (opts.hang) await new Promise(() => {}); if (opts.gotoError) throw new Error(opts.gotoError); return { status: () => 200 }; },
            waitForLoadState: async () => {},
            content: async () => opts.html || "<html><body><main>Rendered text</main></body></html>",
          }),
        };
      },
    };
  };
  return { launch, log };
};

test("render service: renders a page, one context per page, closes it, reuses the browser; images etc. are blocked at the router", async () => {
  const fb = fakeBrowser();
  const svc = createRenderService({ launch: fb.launch, guard: guard() });
  const a = await svc.render(`http://127.0.0.1:${PORT}/contact`);
  const b = await svc.render(`http://127.0.0.1:${PORT}/about`);
  assert.match(a.html, /Rendered text/);
  assert.equal(fb.log.launches, 1);
  assert.equal(fb.log.contexts, 2);
  assert.equal(fb.log.closedContexts, 2);
  assert.equal(fb.log.lastContextOptions.serviceWorkers, "block");
  assert.deepEqual(fb.log.lastContextOptions.permissions, []);
  assert.ok(b.finalUrl);
  const route = (url, type) => { const out = {}; fb.log.router({ request: () => ({ url: () => url, resourceType: () => type, isNavigationRequest: () => false, frame: () => "x" }), continue: () => { out.v = "continue"; }, abort: () => { out.v = "abort"; } }); return out.v; };
  assert.equal(route("https://x.test/a.png", "image"), "abort");
  assert.equal(route("https://x.test/app.js", "script"), "continue");
});

test("render service refuses blocked addresses, robots-disallowed pages and unreadable robots.txt BEFORE any browser is started", async () => {
  const fb = fakeBrowser();
  const svc = createRenderService({ launch: fb.launch, guard: guard() });
  for (const bad of ["http://169.254.169.254/", "http://localhost/", "file:///etc/passwd", "http://10.0.0.1/", "http://user:pw@127.0.0.1/"]) {
    await assert.rejects(() => svc.render(bad), (e) => e.code === "BLOCKED", bad);
  }
  await assert.rejects(() => svc.render(`http://127.0.0.1:${PORT}/private/secret`), (e) => e.code === "ROBOTS_DISALLOWED" && e.status === 403);
  const svc2 = createRenderService({ launch: fb.launch, guard: guard() });
  site.state.robotsStatus = 500;
  await assert.rejects(() => svc2.render(`http://127.0.0.1:${PORT}/contact`), (e) => e.code === "ROBOTS_UNAVAILABLE");
  assert.equal(fb.log.launches, 0);
  const svc3 = createRenderService({ launch: fb.launch, guard: { allowIps: [], allowAnyPort: true } }); // production-like: loopback not allowed
  await assert.rejects(() => svc3.render(`http://127.0.0.1:${PORT}/contact`), (e) => e.code === "BLOCKED");
  assert.equal(fb.log.launches, 0);
});

test("render service: a page that ends up on another site is refused; load failures and timeouts are reported; a timeout recycles the browser", async () => {
  let fb = fakeBrowser({ finalUrl: "http://other.example.test/x" });
  let svc = createRenderService({ launch: fb.launch, guard: guard() });
  await assert.rejects(() => svc.render(`http://127.0.0.1:${PORT}/contact`), (e) => e.code === "PAGE_FAILED");
  fb = fakeBrowser({ gotoError: "net::ERR_FAILED" });
  svc = createRenderService({ launch: fb.launch, guard: guard() });
  await assert.rejects(() => svc.render(`http://127.0.0.1:${PORT}/contact`), (e) => e.code === "PAGE_FAILED");
  fb = fakeBrowser({ hang: true });
  svc = createRenderService({ launch: fb.launch, guard: guard(), hardTimeoutMs: 150 });
  await assert.rejects(() => svc.render(`http://127.0.0.1:${PORT}/contact`), (e) => e.code === "TIMEOUT" && e.status === 504);
  assert.equal(fb.log.closedBrowsers, 1, "a wedged browser is thrown away");
  assert.equal(svc.state().browserUp, false);
});

test("render service: one page at a time, a full queue answers 503, the browser is recycled every N pages, big pages are cut", async () => {
  const fb = fakeBrowser();
  const svc = createRenderService({ launch: fb.launch, guard: guard(), maxQueue: 1, recycleAfter: 3 });
  const url = `http://127.0.0.1:${PORT}/contact`;
  const results = await Promise.allSettled([svc.render(url), svc.render(url), svc.render(url), svc.render(url)]);
  const codes = results.map((r) => (r.status === "fulfilled" ? "ok" : r.reason.code));
  assert.deepEqual(codes.filter((c) => c === "BUSY").length >= 2, true, `1 running + 1 queued, rest busy: ${codes}`);
  assert.equal(codes.filter((c) => c === "ok").length, 2);
  for (let i = 0; i < 4; i++) await svc.render(url);
  assert.ok(fb.log.closedBrowsers >= 1 && fb.log.launches >= 2, "browser recycled");
  const big = fakeBrowser({ html: "x".repeat(50) });
  const svc2 = createRenderService({ launch: big.launch, guard: guard(), maxHtmlBytes: 10 });
  const r = await svc2.render(url);
  assert.equal(r.truncated, true);
  assert.equal(r.html.length, 10);
});

// ─── hardening: launch flags, crash recovery, warm-up, logging ───────────────

test("chromium flags: SSRF proxy with loopback not bypassed, small-/dev/shm and low-memory flags, no single-process", () => {
  const args = chromiumArgs(4321);
  for (const f of ["--proxy-server=http://127.0.0.1:4321", "--proxy-bypass-list=<-loopback>", "--disable-dev-shm-usage", "--no-sandbox", "--disable-gpu", "--renderer-process-limit=1"]) assert.ok(args.includes(f), f);
  assert.ok(args.some((a) => a.startsWith("--js-flags=--max-old-space-size=")));
  assert.ok(!args.includes("--single-process"), "single-process crashes on any renderer fault and takes the browser with it");
});

test("crash recovery: a browser that disconnected is relaunched on the next render; a failed launch is not cached", async () => {
  let launches = 0, handler, connected = true, failNext = false;
  const launch = async () => {
    launches++;
    if (failNext) { failNext = false; throw new Error("spawn failed"); }
    const b = fakeBrowser();
    const inner = await b.launch();
    connected = true;
    return { ...inner, isConnected: () => connected, on: (ev, fn) => { if (ev === "disconnected") handler = fn; } };
  };
  const logs = [];
  const svc = createRenderService({ launch, guard: guard(), log: (m) => logs.push(m) });
  const url = `http://127.0.0.1:${PORT}/contact`;
  await svc.render(url);
  assert.equal(launches, 1);
  connected = false; handler();                     // Chromium died between renders
  assert.equal(svc.state().browserUp, false);
  await svc.render(url);
  assert.equal(launches, 2, "relaunched");
  failNext = true; connected = false; handler();
  await assert.rejects(() => svc.render(url), (e) => e.code === "PAGE_FAILED" && e.status === 502);
  await svc.render(url);                            // the failed launch did not poison the service
  assert.ok(logs.some((l) => /browser disconnected/.test(l)) && logs.some((l) => /^render ok host=127\.0\.0\.1 /.test(l)) && logs.some((l) => /^render fail .*code=PAGE_FAILED/.test(l)));
  assert.ok(logs.every((l) => !l.includes("/contact")), "page paths are never logged");
});

test("warm-up shares one launch with the first render, and a launch that finishes after the cap is closed, not leaked", async () => {
  let launches = 0, closed = 0, release;
  const gate = new Promise((r) => { release = r; });
  const launch = async () => { launches++; await gate; return { ...(await fakeBrowser().launch()), close: async () => { closed++; } }; };
  const svc = createRenderService({ launch, guard: guard() });
  const w = svc.warm();
  const r = svc.render(`http://127.0.0.1:${PORT}/contact`);
  release();
  assert.equal(await w, true);
  await r;
  assert.equal(launches, 1);
  let release2; const gate2 = new Promise((r2) => { release2 = r2; });
  const slow = createRenderService({ launch: async () => { await gate2; return { close: async () => { closed++; }, newContext: async () => {} }; }, guard: guard(), launchTimeoutMs: 30 });
  assert.equal(await slow.warm(), false);
  release2();
  await new Promise((r2) => setTimeout(r2, 20));
  assert.equal(closed, 1, "late browser closed");
});
