/**
 * A fake inlet API for tests. Implements just what ChatFlow calls through
 * @bevingh/sdk-node: POST /v1/events, POST /v1/audit and GET /v1/flags, with
 * Bearer auth. Records every accepted body for assertions.
 *
 * Failure mode: setMode("down") answers every request with a 503 problem.
 */
const http = require("node:http");

const createFakeInlet = ({ apiKey }) => {
  let mode = "normal";
  let flags = [];
  let seq = 0;
  const events = [];
  const audits = [];
  const requests = [];

  const send = (res, status, body, headers = {}) => {
    res.writeHead(status, { "content-type": status >= 400 ? "application/problem+json" : "application/json", ...headers });
    res.end(JSON.stringify(body));
  };
  const problem = (res, status, title) => send(res, status, { type: "about:blank", title, status });

  const server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      let body = {};
      try { body = data ? JSON.parse(data) : {}; } catch { /* ignore */ }
      requests.push({ method: req.method, path: req.url, headers: req.headers, body });

      if (req.headers.authorization !== `Bearer ${apiKey}`) return problem(res, 401, "Invalid key");
      if (mode === "down") return problem(res, 503, "Service unavailable");

      const now = new Date().toISOString();
      if (req.method === "POST" && req.url === "/v1/events") {
        events.push(body);
        return send(res, 202, { id: `evt_${++seq}`, status: "new", deduped: false, receivedAt: now });
      }
      if (req.method === "POST" && req.url === "/v1/audit") {
        audits.push(body);
        return send(res, 201, { id: `aud_${++seq}`, receivedAt: now });
      }
      if (req.method === "GET" && req.url === "/v1/flags") {
        return send(res, 200, { flags }, { ETag: `"v${flags.length}-${seq}"` });
      }
      return problem(res, 404, "Not found");
    });
  });

  return {
    events, audits, requests,
    setMode: (m) => { mode = m; },
    setFlags: (f) => { flags = f; seq += 1; },
    listen: () => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`))),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
};

/** Poll until `check()` is truthy — the app sends to inlet fire-and-forget. */
const waitFor = async (check, { timeoutMs = 3000 } = {}) => {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = check();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  return check();
};

module.exports = { createFakeInlet, waitFor };
