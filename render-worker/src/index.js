/** Entry point: starts the proxy, the browser launcher and the HTTP server. Run by the Dockerfile. */
const { chromium } = require("playwright-core");
const { createProxy } = require("./proxy");
const { createRenderService } = require("./renderer");
const { createServer } = require("./server");
const { chromiumArgs } = require("./launch");

const log = (msg) => console.log(`[render] ${msg}`);

// A stray rejection from a dying browser must not take the whole service down mid-request.
process.on("unhandledRejection", (e) => console.error("[render] unhandled rejection:", e && e.message));

(async () => {
  const proxy = createProxy();
  const proxyPort = await proxy.listen();
  const launch = () => chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined, args: chromiumArgs(proxyPort) });
  const service = createRenderService({ launch, log, onRenderStart: () => proxy.resetMeter() });
  const server = createServer({ secret: process.env.RENDER_WORKER_SECRET, service });
  const port = Number(process.env.PORT) || 10000; // Render sets PORT (10000 by default) and routes to it
  server.listen(port, "0.0.0.0", () => {
    log(`listening on 0.0.0.0:${port}`);
    // Start Chromium now, not on the first render, so the API's wake-up (which polls /health) also warms the browser.
    const t0 = Date.now();
    service.warm().then((ok) => log(ok ? `warm-up ok in ${Date.now() - t0}ms` : "warm-up FAILED (Chromium did not start; renders will retry the launch)"));
  });
  let stopping = false;
  const stop = async (sig) => {
    if (stopping) return; stopping = true; log(`${sig} received, shutting down`);
    setTimeout(() => process.exit(0), 8000).unref(); // Render waits 30 s; don't hang on open keep-alive sockets
    server.close(); server.closeIdleConnections?.();
    try { await service.closeBrowser("shutdown"); await proxy.close(); } catch { /* exiting anyway */ }
    process.exit(0);
  };
  process.on("SIGTERM", () => stop("SIGTERM")); process.on("SIGINT", () => stop("SIGINT"));
})().catch((e) => { console.error("[render] fatal:", e.message); process.exit(1); });
