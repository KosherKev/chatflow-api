# Website indexer: sitemap and JavaScript rendering

Status: sitemap support (PR #5) and the render worker (stacked on it) are built; the worker is off until Kevin deploys it and sets the env vars.

## Today

`src/services/knowledge/crawler.js` fetches raw HTML through `safeFetch` (SSRF guard), follows same-host links
(depth 2, max 30 pages, 30 s total, 512 kB per response, 20 kB of text per page), and honours robots.txt
(404 = allowed, 5xx = stop). A JavaScript single-page app (SPA) serves an empty `<div id="root">`, so it has
no text and no links and indexes as nothing ("No readable text was found").

## Built now: sitemap support

- Reads `Sitemap:` lines from robots.txt plus `/sitemap.xml`, and follows sitemap index files.
- Same host only (each sitemap file and each listed URL). Every fetch goes through `safeGet`, so private IPs and
  redirects to them are blocked exactly as for pages. Broken, hostile or missing sitemaps are ignored and the normal crawl runs.
- Caps: 5 sitemap files, index depth 2, 500 URLs read. Listed pages obey the same 30-page cap, 30 s budget,
  robots.txt rules, no-query-string and file-extension filters. They are queued right after the home page.
- Limits: `.xml.gz` sitemaps are not read (we send no `Accept-Encoding`). This only helps if the SPA publishes
  a sitemap *and* the listed pages contain text in their HTML (prerendered or server-rendered). A pure client-rendered
  SPA with a sitemap still yields empty pages, which is why rendering is needed.

## JavaScript rendering: options

| | A. Chromium inside the API process | B. Separate render worker (Render service/cron) | C. Hosted rendering API | D. Lighter fallbacks only |
|---|---|---|---|---|
| What | Playwright/Puppeteer launched from the Express process | Small private service running headless Chromium; API calls it | Browserless, ScrapingBee, Cloudflare Browser Rendering, etc. | Read SPA's JSON/prerendered routes, `<noscript>`, meta tags, `llms.txt` |
| Memory | +300-500 MB per browser; a 512 MB API instance dies or evicts the chat server | Isolated; needs a 1-2 GB instance | None on our side | None |
| Cost | Forces a bigger API plan for everyone | ~$25-85/mo always on, or a job that starts per index | Per-page or per-minute fees; usually pennies for 30 pages | Free |
| Risk | Chromium crash or hang takes down live chat; large attack surface next to prod DB credentials | Contained blast radius; no DB credentials on the worker | Third party fetches tenant URLs (their SSRF, their robots handling); sends site content to a vendor | Works on few sites |
| SSRF | Browser makes its own sub-requests (scripts, XHR) that bypass our `safeGet` unless we proxy/intercept all of them | Same problem, but the worker can run with no route to internal networks | Vendor's problem, but we cannot verify it | Unchanged: already covered |
| Effort | Medium | Medium-high (new deploy, auth between services) | Low | Low, unreliable |

### Chosen: B, a separate render worker on Render's free tier (Kevin's decisions)

Built in `render-worker/` (own Dockerfile and package; reuses `safeFetch.js` and `robots.js` from the API so the rules can't drift).
Client in `src/services/knowledge/renderClient.js`, used by `crawler.js`, budgeted in `siteIndexer.js`. Setup steps: `render-worker/README.md`.

**Render free web service, from Render's docs (checked 2026-12-18):** 0.1 CPU, 512 MB RAM; spins down after 15 min without
inbound traffic and takes about a minute to wake; 750 free instance hours per workspace per month (the API service counts against
the same pool if it is also free, a spun-down service uses none); can't receive private-network traffic (so the API calls the worker's
public `onrender.com` URL with a bearer secret); "Render might restart a Free web service at any time".

**Will Chromium fit?** Probably, barely, and slowly. These are estimates, NOT measurements (I could not pull the ~1.5 GB Playwright image
in this session to measure): Node worker ~60-80 MB + Chromium browser/renderer/utility processes ~250-350 MB for a light page with images
off = roughly 330-430 MB of 512 MB. A heavy SPA can exceed that and the instance will be OOM-restarted (the worker survives that: the API
sees a failed render and falls back). At 0.1 CPU expect ~5-15 s per page, so a 12-page crawl takes about 1-3 min, hence the 120 s budget.
If Metrics show memory near the limit or repeated restarts, the free tier is not enough: turn the feature off (`RENDER_WORKER_ENABLED=false`)
or move the worker to a paid plan with more RAM (Starter is 512 MB too; Standard is 2 GB).

**Flow.** Static fetch first. Only if a page's extracted text is under `RENDER_MIN_TEXT_CHARS` (40, the same floor below which the crawler
discards a page anyway) is it sent to the worker; pages with content are never rendered. Links found in the rendered DOM are followed
under the normal depth/page/host rules; sitemap routes are rendered the same way.

**Free-tier behaviour.** First render in a crawl wakes the worker by polling `/health` (up to `RENDER_WAKE_TIMEOUT_MS`, 60 s; the wake happens lazily on the first page whose static HTML is empty, so server-rendered sites never wake it, and the wait is excluded from the crawl budget and render reserve and logged as `[indexer] render worker wake ms=… excluded from budget`). If it
doesn't wake, or fails twice, or rejects our secret, rendering is switched off for the rest of that crawl and the static result is
used (skip reason: "needs JavaScript; render failed ..."). A worker outage never fails an index that static crawling can complete.
One page at a time, queue of 3 then 503, 20 s page / 28 s hard timeout, one reused browser recycled every 20 pages and after a timeout,
fresh context per page, 3 MB HTML cap.

**Safety.** Page URL: same SSRF rules as `safeFetch`. All Chromium traffic is forced through a local proxy with the same rules (private,
loopback, link-local and metadata addresses refused; connects to the address that passed the check, so no rebinding; ports 80/443; 15 MB
per page). robots.txt is checked by the API and again by the worker (404 allowed, 5xx refuses). Navigation can't leave the site; no
`file:`/`data:`, no images/media/fonts, no service workers or persisted storage. Chromium runs with `--no-sandbox` (common in containers);
the container has no database credentials and only one secret, and its network is the SSRF proxy.

**Gating and caps (all env, defaults conservative).** Off unless `RENDER_WORKER_ENABLED=true` plus URL and secret. Only reachable from the
Pro-gated re-index route. `RENDER_DAILY_PAGES_PER_TENANT=40` rendered pages per rolling 24 h, shared across a tenant's properties
(stored as `renderUsage` on the site source; concurrent crawls can overshoot by one crawl's allowance), `RENDER_MAX_PAGES_PER_CRAWL=12`.
Page cap stays 30; crawl time budget is 120 s when rendering is on, 30 s otherwise (worker wake-up not counted), with a hard wall-time ceiling of budget + 90 s.

Not done / limits: sitemap `.xml.gz` stays unsupported and the 500-URL cap stays (Kevin's call). The real Chromium path (`render-worker/src/index.js`
launch flags, Dockerfile) has NOT been run end to end; everything around it is tested with a fake browser and a fake worker.
