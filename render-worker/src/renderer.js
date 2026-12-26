/**
 * Render one page with headless Chromium, built for a 512 MB / 0.1 CPU free instance:
 * one page at a time (a queue of at most `maxQueue`), one reused browser, a fresh
 * context per page (no cookies/storage carried over), images/media/fonts never
 * downloaded, hard timeouts, and the browser is recycled every `recycleAfter` pages
 * (and after any timeout/crash) so memory can't creep up.
 *
 * Safety: the page URL is validated (SSRF), robots.txt is re-checked HERE too (fail
 * closed on 5xx), main-frame navigation may not leave the site, and all browser traffic
 * goes through proxy.js. `launch` is injected so tests can use a fake browser.
 */
const { assertPublicUrl, safeGet, sameHost, SsrfError } = require("../../src/services/knowledge/safeFetch");
const { parseRobots, robotsAllows } = require("../../src/services/knowledge/robots");

class RenderFailure extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const BLOCKED_TYPES = new Set(["image", "media", "font"]);

/** Decide whether the browser may make a request. Exported for tests. */
const allowRequest = ({ url, resourceType, isMainFrameNavigation }, origin) => {
  let u; try { u = new URL(url); } catch { return false; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return false;   // no data:, file:, blob: navigation tricks; ws via proxy only
  if (BLOCKED_TYPES.has(resourceType)) return false;
  if (isMainFrameNavigation && !sameHost(origin, u)) return false;
  return true;
};

/**
 * Time budget per render (the API's client gives up after 30 s, so the worker must answer before that):
 *   robots.txt <= 7 s (cached 10 min), then page load <= pageTimeoutMs + idleWaitMs, all under hardTimeoutMs (20 s).
 * Starting Chromium is NOT counted: on a 0.1 CPU instance a cold launch can take 10-40 s, and killing it at the
 * deadline would make every first render fail. It has its own cap (launchTimeoutMs) and is shared by all callers.
 */
const createRenderService = ({ launch, guard = {}, maxQueue = 3, recycleAfter = 20, pageTimeoutMs = 13000, hardTimeoutMs = 20000, idleWaitMs = 4000, robotsTimeoutMs = 7000, launchTimeoutMs = 90000, maxHtmlBytes = 3 * 1024 * 1024, onRecycle, onRenderStart, log = () => {} } = {}) => {
  let browserP = null, rendersSinceLaunch = 0, running = 0, waiting = 0, chain = Promise.resolve();
  const robotsCache = new Map(); // origin -> { rules, at }
  const host = (u) => { try { return new URL(u).hostname; } catch { return "?"; } };

  // One shared launch promise, so a warm-up, a retry and a queued job never start two Chromiums on a 512 MB box.
  const startBrowser = () => {
    const t0 = Date.now();
    let late = false, timer;
    const p = Promise.resolve().then(launch);
    const capped = new Promise((_, rej) => { timer = setTimeout(() => { late = true; rej(new Error("browser launch timed out")); }, launchTimeoutMs); });
    p.then((b) => { clearTimeout(timer); if (late) b.close?.().catch(() => {}); }, () => clearTimeout(timer)); // a browser that finishes starting after we gave up must not leak
    const out = Promise.race([p, capped]).then((b) => {
      log(`browser launched in ${Date.now() - t0}ms`);
      b.on?.("disconnected", () => { if (browserP === out) { browserP = null; rendersSinceLaunch = 0; log("browser disconnected (crash or kill); will relaunch on next render"); } });
      return b;
    });
    out.catch((err) => { if (browserP === out) browserP = null; log(`browser launch failed: ${err.message}`); });
    return out;
  };
  const getBrowser = async () => {
    if (browserP) { const b = await browserP.catch(() => null); if (b && b.isConnected?.() !== false) return b; if (browserP) { /* stale or failed */ browserP = null; } }
    browserP = startBrowser();
    return browserP;
  };
  const closeBrowser = async (reason = "recycle") => {
    const p = browserP; browserP = null; rendersSinceLaunch = 0;
    if (!p) return;
    try { const b = await p; await Promise.race([b.close(), new Promise((r) => setTimeout(r, 5000))]); } catch { /* already gone */ }
    log(`browser closed (${reason})`); onRecycle?.();
  };
  const warm = () => getBrowser().then(() => true, () => false);

  const checkRobots = async (u) => {
    const hit = robotsCache.get(u.origin);
    let rules;
    if (hit && Date.now() - hit.at < 10 * 60 * 1000) rules = hit.rules;
    else {
      let rr;
      try { rr = await safeGet(new URL("/robots.txt", u).href, { ...guard, timeoutMs: robotsTimeoutMs - 1000, maxBytes: 256 * 1024 }); }
      catch (err) { if (err instanceof SsrfError) throw new RenderFailure(400, "BLOCKED", "That address isn't a public website"); throw new RenderFailure(502, "ROBOTS_UNAVAILABLE", "Couldn't read robots.txt"); }
      if (rr.status >= 500) throw new RenderFailure(502, "ROBOTS_UNAVAILABLE", "robots.txt is unavailable");
      rules = rr.status === 200 ? parseRobots(rr.body.toString("utf8")) : [];
      robotsCache.set(u.origin, { rules, at: Date.now() });
    }
    if (!robotsAllows(rules, u.pathname + u.search)) throw new RenderFailure(403, "ROBOTS_DISALLOWED", "robots.txt asks crawlers not to index this page");
  };

  const doRender = async (u, b) => {
    const ctx = await b.newContext({ viewport: { width: 800, height: 600 }, serviceWorkers: "block", acceptDownloads: false, javaScriptEnabled: true, permissions: [], userAgent: "ChatFlowBot/1.0 (website indexer for a site owner who enabled it)" });
    try {
      let opened = 0;
      ctx.on?.("page", (p) => { if (++opened > 1) p.close().catch(() => {}); }); // popups/new tabs: only our own page may live
      const page = await ctx.newPage();
      page.on("dialog", (d) => d.dismiss().catch(() => {}));
      await ctx.route("**/*", (route) => {
        const req = route.request();
        const ok = allowRequest({ url: req.url(), resourceType: req.resourceType(), isMainFrameNavigation: req.isNavigationRequest() && req.frame() === page.mainFrame() }, u);
        return Promise.resolve(ok ? route.continue() : route.abort()).catch(() => {}); // the context may already be closing
      });
      let status = 0;
      try {
        const resp = await page.goto(u.href, { waitUntil: "domcontentloaded", timeout: pageTimeoutMs });
        status = resp ? resp.status() : 0;
      } catch (err) { throw new RenderFailure(/timeout/i.test(err.message) ? 504 : 502, /timeout/i.test(err.message) ? "TIMEOUT" : "PAGE_FAILED", "The page couldn't be loaded"); }
      await page.waitForLoadState("networkidle", { timeout: idleWaitMs }).catch(() => {}); // chatty pages: take what we have
      const finalUrl = page.url();
      if (!sameHost(u, new URL(finalUrl))) throw new RenderFailure(502, "PAGE_FAILED", "The page left the site");
      let html = await page.content();
      let truncated = false;
      if (Buffer.byteLength(html) > maxHtmlBytes) { html = html.slice(0, maxHtmlBytes); truncated = true; }
      return { finalUrl, status, html, truncated };
    } finally { await ctx.close().catch(() => {}); }
  };

  const render = async (rawUrl) => {
    let u;
    try { u = assertPublicUrl(rawUrl, guard); } catch (err) { throw new RenderFailure(400, "BLOCKED", err.message); }
    if (running + waiting >= 1 + maxQueue) throw new RenderFailure(503, "BUSY", "The render service is busy");
    waiting++;
    const job = chain.then(async () => {
      waiting--; running++;
      const t0 = Date.now(), h = host(u.href);
      let timer;
      try {
        let rt;
        await Promise.race([checkRobots(u), new Promise((_, rej) => { rt = setTimeout(() => rej(new RenderFailure(502, "ROBOTS_UNAVAILABLE", "Couldn't read robots.txt in time")), robotsTimeoutMs); })]).finally(() => clearTimeout(rt));
        let b;
        try { b = await getBrowser(); } catch { throw new RenderFailure(502, "PAGE_FAILED", "The renderer isn't ready"); }
        onRenderStart?.();
        const work = doRender(u, b);
        work.catch(() => {}); // if the timeout wins, don't leave an unhandled rejection
        const result = await Promise.race([work, new Promise((_, rej) => { timer = setTimeout(() => rej(new RenderFailure(504, "TIMEOUT", "The page took too long to render")), hardTimeoutMs); })]);
        log(`render ok host=${h} status=${result.status} html=${Math.round(result.html.length / 1024)}kB truncated=${result.truncated} ms=${Date.now() - t0} rss=${Math.round(process.memoryUsage().rss / 1048576)}MB`);
        if (++rendersSinceLaunch >= recycleAfter) await closeBrowser(`recycle after ${recycleAfter} pages`);
        return result;
      } catch (err) {
        const known = err instanceof RenderFailure;
        log(`render fail host=${h} code=${known ? err.code : "UNEXPECTED"} ms=${Date.now() - t0}${known ? "" : ` err=${String(err.message).slice(0, 120)}`}`);
        if (err.code === "TIMEOUT" || !known) await closeBrowser(err.code === "TIMEOUT" ? "timeout" : "unexpected error"); // possibly wedged or crashed: start fresh next time
        throw known ? err : new RenderFailure(502, "PAGE_FAILED", "Rendering failed");
      } finally { clearTimeout(timer); running--; }
    });
    chain = job.catch(() => {});
    return job;
  };

  return { render, closeBrowser, warm, state: () => ({ running, waiting, rendersSinceLaunch, browserUp: !!browserP }) };
};

module.exports = { createRenderService, allowRequest, RenderFailure };
