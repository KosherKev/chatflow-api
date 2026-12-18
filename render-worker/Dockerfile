# Build context is the REPO ROOT (the worker reuses safeFetch.js and robots.js so the SSRF and robots rules
# stay identical to the API's). Dockerfile path: render-worker/Dockerfile
FROM mcr.microsoft.com/playwright:v1.49.1-jammy
WORKDIR /app
COPY render-worker/package.json ./render-worker/package.json
RUN cd render-worker && npm install --omit=dev --no-audit --no-fund
COPY render-worker/src ./render-worker/src
COPY src/services/knowledge/safeFetch.js src/services/knowledge/robots.js ./src/services/knowledge/
ENV NODE_ENV=production
USER pwuser
CMD ["node", "render-worker/src/index.js"]
