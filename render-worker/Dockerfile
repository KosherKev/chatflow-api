# Build context is the REPO ROOT (the worker reuses safeFetch.js and robots.js so the SSRF and robots rules
# stay identical to the API's). Dockerfile path: render-worker/Dockerfile
#
# Slim image: Node + Chromium only (~0.6 GB) instead of mcr.microsoft.com/playwright (~1.5 GB, all three browsers).
# The Chromium build is whatever playwright-core's pinned version (render-worker/package.json) downloads, so the
# library and the browser can never drift apart. If you bump playwright-core, nothing else needs to change.
FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
# tini = PID 1 that reaps Chromium's zombie children (Playwright's Docker docs recommend `docker run --init`; Render can't pass it).
RUN apt-get update && apt-get install -y --no-install-recommends tini && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY render-worker/package.json ./render-worker/package.json
# Cached layer: only re-runs when package.json changes. --with-deps installs Chromium's system libraries and fonts.
RUN cd render-worker && npm install --omit=dev --no-audit --no-fund \
 && npx playwright-core install --with-deps chromium \
 && rm -rf /var/lib/apt/lists/* /root/.npm
COPY render-worker/src ./render-worker/src
COPY src/services/knowledge/safeFetch.js src/services/knowledge/robots.js ./src/services/knowledge/
RUN useradd --create-home --uid 1001 pwuser
USER pwuser
ENTRYPOINT ["/usr/bin/tini", "--"]
# 128 MB heap cap for the Node side so Chromium keeps the rest of the 512 MB
CMD ["node", "--max-old-space-size=128", "render-worker/src/index.js"]
