# Chatflow render worker

Headless Chromium behind a tiny authenticated HTTP API. The Chatflow API calls it only for pages whose plain HTML
has (almost) no text, i.e. JavaScript single-page apps, and only for Pro properties. Pages with content are never rendered.

```
GET  /health                      -> 200 {"ok":true}    (no auth; the API polls it to wake the free instance)
POST /render {"url": "..."}       Authorization: Bearer <RENDER_WORKER_SECRET>
                                  -> 200 {finalUrl, status, html, truncated}
                                     400 BLOCKED | 401 | 403 ROBOTS_DISALLOWED | 502 PAGE_FAILED/ROBOTS_UNAVAILABLE | 503 BUSY | 504 TIMEOUT
```

## Safety
- Page URL checked with the same rules as the API's `safeFetch` (public http/https only, ports 80/443, no credentials, no internal names).
- Chromium is started with `--proxy-server` pointing at a local proxy (`src/proxy.js`) and loopback is NOT bypassed, so every
  request (page, scripts, XHR, websockets) is checked: private/loopback/link-local/metadata IPs refused, and the connection goes to
  the exact address that passed the check (no DNS rebinding). 15 MB total per page.
- robots.txt of the page's site is re-checked inside the worker (404 allowed, 5xx refuses). Main-frame navigation can't leave the site;
  `file:`/`data:`, images, media, fonts and service workers are blocked; no cookies or storage persist between pages (new context each time).
- Holds no database credentials and no tenant data. Only secret: `RENDER_WORKER_SECRET`.

## Limits (free instance: 512 MB RAM, 0.1 CPU)
One page at a time, queue of 3 (then 503), browser recycled every 20 pages and after any timeout, 3 MB HTML cap per page.
Time budget per render, kept under the API client's 30 s (`RENDER_PAGE_TIMEOUT_MS`): robots.txt <= 7 s (cached 10 min), page load 13 s + 4 s network-idle wait,
20 s hard stop. Starting Chromium is not counted against that (a cold launch on 0.1 CPU can take 10-40 s); it has its own 90 s cap.
Chromium is started at boot (so the API's wake-up poll also warms it), relaunched automatically if it crashes, and the image uses `tini` to reap zombie processes.

## Deploy by hand on Render (nothing here deploys itself)
1. Dashboard > New > **Web Service** > this repo (`KosherKev/chatflow-api`), branch `main`.
2. **Language: Docker**. Dockerfile path: `render-worker/Dockerfile`. Docker build context directory: `.` (repo root, NOT render-worker/).
3. Instance type: **Free**. Region: same as the API.
4. Environment variable: `RENDER_WORKER_SECRET` = a long random value (e.g. `openssl rand -hex 32`). Keep it out of chat/commits.
5. Health check path: `/health`. Auto-deploy: on, with a **Build Filter** including only `render-worker/**`, `src/services/knowledge/safeFetch.js`, `src/services/knowledge/robots.js`.
   Also add a Build Filter on the API service that ignores `render-worker/**` so worker-only commits don't redeploy production.
6. Note the service URL (`https://<name>.onrender.com`). On the **API** service set `RENDER_WORKER_URL` = that URL, `RENDER_WORKER_SECRET` = the same value,
   and finally `RENDER_WORKER_ENABLED=true`. Until that last step the feature stays off.
7. Check the worker's Metrics tab after the first few renders. If memory sits near 512 MB or it restarts, the free tier is too small:
   leave `RENDER_WORKER_ENABLED=false` (indexing keeps working from static HTML) or move the worker to a paid plan with more RAM (Render's Starter is still 512 MB, 0.5 CPU; Standard is 1 CPU, 2 GB).

## First deploy checklist
1. Deploy the worker with the steps above, leaving `RENDER_WORKER_ENABLED` unset/false on the API.
2. Watch the build log: `npx playwright-core install --with-deps chromium` must finish (image is about 0.6 GB; first build takes several minutes).
3. Watch the runtime log for the healthy sequence (next section). The service should go "Live" on `/health`.
4. From your own machine: `curl https://<name>.onrender.com/health` returns `{"ok":true}`; `curl -X POST .../render` without the token returns 401.
5. Render one real JS-only page with the secret (do not paste the secret anywhere shared):
   `curl -s -X POST https://<name>.onrender.com/render -H "authorization: Bearer $RENDER_WORKER_SECRET" -H 'content-type: application/json' -d '{"url":"https://<a JS-only site you own>/"}' | head -c 400`
6. Only then set `RENDER_WORKER_URL`, `RENDER_WORKER_SECRET` and `RENDER_WORKER_ENABLED=true` on the API and run an index on a Pro test property.
7. Let it sit 20+ minutes so it sleeps, then index again: the first page should still succeed (cold start path).

## What to look for in the Render logs and Metrics
Healthy start-up, in order:
```
[render] listening on 0.0.0.0:10000
[render] browser launched in 3500ms          (several seconds to ~40 s on the free CPU is normal)
[render] warm-up ok in 3600ms
```
Per page: `[render] render ok host=example.com status=200 html=84kB truncated=false ms=6200 rss=70MB` (hosts only, never paths or query strings).
`ms` should be well under 20000; `rss` is the Node process only (Chromium is separate, see Metrics).

Normal, not a problem: `render fail host=... code=ROBOTS_DISALLOWED|BLOCKED|PAGE_FAILED` (that page's problem), `browser closed (recycle after 20 pages)`.

Investigate:
- `warm-up FAILED` or `browser launch failed: ...`: Chromium can't start (missing libs, out of memory). Renders return 502 `PAGE_FAILED`; the API falls back to static HTML.
- `browser disconnected (crash or kill)`: Chromium died, usually out of memory. A single one after a heavy page is tolerable (it relaunches); repeated ones mean the free tier is too small.
- `render fail ... code=TIMEOUT` repeated, or `browser closed (timeout)`: pages are too heavy for 0.1 CPU.
- Container restart / `Ran out of memory (used over 512MB)` in Render events: too small. Set `RENDER_WORKER_ENABLED=false` or upgrade the plan.
- `unhandled rejection` lines: report them, they are bugs.

Metrics tab: memory should idle around 150-250 MB and peak under about 450 MB during a render, then fall after each recycle (every 20 pages).
A staircase that never falls, or flat-lining at 512 MB, is a leak or an undersized plan. CPU sits at the 0.1 cap while rendering, which is why pages take seconds.
No activity for 15 minutes means Render sleeps the service; the next API call wakes it (logs restart from `listening`), taking up to about a minute.

Local run (needs Chromium; `npx playwright install chromium`): `cd render-worker && npm install && RENDER_WORKER_SECRET=... node src/index.js`
(run from a checkout so `../src/services/knowledge/*.js` resolves).
