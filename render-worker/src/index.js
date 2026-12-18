/** Entry point: starts the proxy, the browser launcher and the HTTP server. Run by the Dockerfile. */
const { chromium } = require("playwright-core");
const { createProxy } = require("./proxy");
const { createRenderService } = require("./renderer");
const { createServer } = require("./server");

(async () => {
  const proxy = createProxy();
  const proxyPort = await proxy.listen();
  const launch = () => chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    args: [
      `--proxy-server=http://127.0.0.1:${proxyPort}`, "--proxy-bypass-list=<-loopback>", // everything through the SSRF proxy, loopback too
      "--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu", "--disable-extensions", "--disable-background-networking",
      "--disable-component-update", "--no-first-run", "--mute-audio", "--renderer-process-limit=1", "--js-flags=--max-old-space-size=192",
    ],
  });
  const service = createRenderService({ launch, onRenderStart: () => proxy.resetMeter() });
  const server = createServer({ secret: process.env.RENDER_WORKER_SECRET, service });
  server.listen(Number(process.env.PORT) || 10000, "0.0.0.0", () => console.log("render worker listening"));
  const stop = async () => { server.close(); await service.closeBrowser(); await proxy.close(); process.exit(0); };
  process.on("SIGTERM", stop); process.on("SIGINT", stop);
})().catch((e) => { console.error(e.message); process.exit(1); });
