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
One page at a time, queue of 3 (then 503), 20 s page / 28 s hard timeout, browser recycled every 20 pages and after any timeout,
3 MB HTML cap per page.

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

Local run (needs Chromium; `npx playwright install chromium`): `cd render-worker && npm install && RENDER_WORKER_SECRET=... node src/index.js`
(run from a checkout so `../src/services/knowledge/*.js` resolves).
