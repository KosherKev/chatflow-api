/**
 * Chromium launch flags, kept in one place so a test can pin the important ones.
 * Tuned for Render Free (512 MB RAM, 0.1 CPU, small /dev/shm, no way to pass docker --init or a seccomp profile).
 */
const chromiumArgs = (proxyPort) => [
  `--proxy-server=http://127.0.0.1:${proxyPort}`, "--proxy-bypass-list=<-loopback>", // everything through the SSRF proxy, loopback too
  // Render containers can't grant the user namespaces Chromium's sandbox needs. Compensations: the container is the
  // boundary, it holds no secrets but the shared one, runs as a non-root user, and all traffic goes through the SSRF proxy.
  "--no-sandbox", "--no-zygote",
  "--disable-dev-shm-usage",                     // /dev/shm is 64 MB on Render: use /tmp instead
  "--disable-gpu", "--disable-software-rasterizer",
  "--disable-extensions", "--disable-background-networking", "--disable-component-update", "--disable-breakpad", "--disable-sync",
  "--disable-features=Translate,MediaRouter,OptimizationHints,AudioServiceOutOfProcess",
  "--no-first-run", "--mute-audio",
  "--renderer-process-limit=1",                  // one renderer process: a page at a time anyway
  "--js-flags=--max-old-space-size=192",
];

module.exports = { chromiumArgs };
