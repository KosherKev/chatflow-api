/**
 * Client for the JavaScript render worker (AI plan A2, rendering phase).
 *
 * The worker is a separate Render service (render-worker/) that runs headless
 * Chromium. It is OFF unless RENDER_WORKER_ENABLED=true and RENDER_WORKER_URL and
 * RENDER_WORKER_SECRET are set. The worker URL comes from OUR env, never from a
 * tenant, so it is called with plain fetch; the tenant's page URL is only ever sent
 * to the worker, which applies its own SSRF + robots.txt checks.
 *
 * Built for a free Render instance: it spins down after 15 idle minutes and takes
 * about a minute to wake. So: wake once (poll /health with a deadline), render one
 * page at a time, and on any trouble give up for the rest of the crawl so the
 * caller falls back to the static HTML it already has.
 */

class RenderError extends Error {
  constructor(message, code = "RENDER_FAILED") { super(message); this.name = "RenderError"; this.code = code; }
}

const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };

/** Env-driven settings, with conservative defaults (free-tier sized). */
const renderConfig = (env = process.env) => ({
  enabled: env.RENDER_WORKER_ENABLED === "true" && !!env.RENDER_WORKER_URL && !!env.RENDER_WORKER_SECRET,
  url: String(env.RENDER_WORKER_URL || "").replace(/\/+$/, ""),
  secret: env.RENDER_WORKER_SECRET || "",
  dailyPagesPerTenant: num(env.RENDER_DAILY_PAGES_PER_TENANT, 40),
  maxPagesPerCrawl: num(env.RENDER_MAX_PAGES_PER_CRAWL, 12),
  minTextChars: num(env.RENDER_MIN_TEXT_CHARS, 40),   // static text shorter than this = "empty" (the crawler drops such pages anyway), worth rendering
  shellMaxTextChars: num(env.RENDER_SHELL_MAX_TEXT_CHARS, 300), // static page with NO same-site links and less body text than this is treated as a JS shell
  wakeTimeoutMs: num(env.RENDER_WAKE_TIMEOUT_MS, 60000),
  pageTimeoutMs: num(env.RENDER_PAGE_TIMEOUT_MS, 30000),
  crawlBudgetMs: num(env.RENDER_CRAWL_BUDGET_MS, 120000),
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * @param {object} o  { url, secret, maxPages, minTextChars, wakeTimeoutMs, pageTimeoutMs, fetchImpl, retryDelayMs, pollMs }
 * @returns {{ render(url:string):Promise<{html:string, finalUrl:string}>, canRender():boolean, minTextChars:number, stats:{attempted:number, rendered:number}, lastError:string|null }}
 */
const createRenderer = (o) => {
  const f = o.fetchImpl || fetch;
  const wakeTimeoutMs = o.wakeTimeoutMs ?? 60000;
  const pageTimeoutMs = o.pageTimeoutMs ?? 30000;
  const retryDelayMs = o.retryDelayMs ?? 2000;
  const pollMs = o.pollMs ?? 3000;
  const state = { warm: false, dead: false, failures: 0 };
  const stats = { attempted: 0, rendered: 0 };
  const r = { stats, lastError: null, minTextChars: o.minTextChars ?? 40, shellMaxTextChars: o.shellMaxTextChars ?? 300 };
  const die = (message, code) => { state.dead = true; r.lastError = message; throw new RenderError(message, code); };

  const wake = async () => {
    if (state.warm) return;
    const deadline = Date.now() + wakeTimeoutMs;
    for (;;) {
      try {
        const res = await f(`${o.url}/health`, { signal: AbortSignal.timeout(Math.min(10000, Math.max(1000, deadline - Date.now()))) });
        if (res.status === 200) { state.warm = true; return; }
      } catch { /* cold start: connection refused / platform loading page / timeout — keep polling */ }
      if (Date.now() + pollMs >= deadline) die("The render service didn't wake up in time", "RENDER_COLD_START");
      await sleep(pollMs);
    }
  };

  // Public so the crawler can wake the worker lazily and keep that wait off its clock. Throws RenderError (and disables the renderer) on timeout.
  r.wake = wake;
  r.isWarm = () => state.warm;

  r.canRender = () => !state.dead && stats.attempted < (o.maxPages ?? 12);

  r.render = async (pageUrl) => {
    if (!r.canRender()) throw new RenderError(r.lastError || "Render limit reached", "RENDER_UNAVAILABLE");
    await wake();
    stats.attempted++;
    for (let attempt = 0; attempt < 2; attempt++) {
      let res;
      try {
        res = await f(`${o.url}/render`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${o.secret}` },
          body: JSON.stringify({ url: pageUrl }),
          signal: AbortSignal.timeout(pageTimeoutMs),
        });
      } catch (err) {
        state.warm = false; // may have been recycled; re-check health next time
        if (attempt === 0) { await sleep(retryDelayMs); continue; }
        if (++state.failures >= 2) state.dead = true;
        r.lastError = "The render service didn't respond";
        throw new RenderError(r.lastError, "RENDER_TIMEOUT");
      }
      if (res.status === 401 || res.status === 403) die("The render service rejected our credentials", "RENDER_AUTH");
      if ((res.status === 503 || res.status === 502 || res.status === 429) && attempt === 0) { await sleep(retryDelayMs); continue; }
      let body = null;
      try { body = await res.json(); } catch { /* non-JSON error page */ }
      if (res.status === 200 && body && typeof body.html === "string") {
        state.failures = 0; stats.rendered++;
        return { html: body.html, finalUrl: body.finalUrl || pageUrl };
      }
      // Page-level refusals (robots, blocked address, page failed) are not outages: don't count them toward giving up.
      const code = body?.code || `HTTP_${res.status}`;
      const pageLevel = ["ROBOTS_DISALLOWED", "BLOCKED", "PAGE_FAILED", "TOO_LARGE", "TIMEOUT"].includes(code);
      if (!pageLevel && ++state.failures >= 2) state.dead = true;
      r.lastError = body?.error || `The render service returned ${res.status}`;
      throw new RenderError(r.lastError, code);
    }
    throw new RenderError("The render service is busy", "RENDER_BUSY");
  };
  return r;
};

module.exports = { createRenderer, renderConfig, RenderError };
