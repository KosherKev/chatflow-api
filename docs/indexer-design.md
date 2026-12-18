# Website indexer: sitemap and JavaScript rendering

Status: sitemap support is built (this PR). JS rendering is a proposal; Kevin picks the option.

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

### Recommendation: B, a separate render worker, behind the existing crawler

Why: it keeps Chromium's memory and crashes away from live chat, and lets us sandbox the browser's network. A is
cheapest to wire but one runaway page can take down production with no staging. C is the fastest path and a
reasonable stop-gap, but it ships tenants' site content to a vendor and we can't enforce our own SSRF rules.
D alone does not solve the stated problem (FYP frontend).

Shape:
- Worker exposes `POST /render {url}` returning `{finalUrl, html}`, authenticated with a shared secret, with its own
  network policy: DNS resolved by a validating resolver, and Playwright request interception that aborts any request to
  a non-public IP or non-80/443 port (re-using the `isBlockedIp` rules), a different host than the page for navigation
  (sub-resources like CDN scripts are allowed but still IP-checked), `file:`/`data:` navigation, downloads, and service workers.
- Render, wait for network idle (max 10 s), take `document.documentElement.outerHTML`, hand back to the existing
  `extractPage`. Everything downstream (injection stripping, limits, chunking) is unchanged.
- The API runs the same robots.txt check *before* asking the worker, so rendering never fetches a disallowed path.
  Link discovery from the rendered DOM (SPA routes) uses the same same-host, depth and page caps.
- Limits: per page 15 s hard timeout, 3 MB rendered HTML cap, max 1 render at a time per worker plus a queue,
  browser context discarded per page (no cookies shared), JS dialogs auto-dismissed, no permissions, blocked images/fonts/media to save time.
  Crawl overall budget raises from 30 s to about 120 s for rendered crawls, and re-index is already a background job.
- Plan gating: Pro only (Pro already gates the indexer and AI reply). Add a per-tenant daily render-page budget,
  reusing the existing re-index minimum interval and daily cap.
- Fallback order per page: static HTML if it already has >= `minTextChars` of text (cheap, most sites); otherwise
  rendered HTML if the worker is configured and the plan allows; if the worker is down, times out or is off, keep the
  static result, mark the page "needs JavaScript" in `skipped`, and surface that reason to the owner. A worker outage must never fail an index
  that static crawling can complete.
- Rollout: feature flag via env (`RENDER_WORKER_URL` unset = off), tested against a fake worker (an HTTP stub, as the
  fixture site does today) so the test suite never needs Chromium.

## Decisions for Kevin (rendering phase)

1. Option: B worker (recommended), C hosted API as a quick start, or A in-process (not recommended).
2. Budget: accept an extra Render service (~$25+/mo) or per-page vendor fees. If C, which vendor and is sending tenant site content to them acceptable?
3. Gating: Pro only, and what daily rendered-page cap per tenant.
4. Trigger: render only when static HTML is empty (recommended, cheapest), or always for Pro.
5. Time budget: allow the rendered crawl up to about 2 minutes, and a page cap of 30 or higher for rendered sites.
6. Whether to also support `.xml.gz` sitemaps and raise the 500-URL read cap.
