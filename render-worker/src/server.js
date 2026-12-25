/**
 * Render worker HTTP API (AI plan A2, rendering phase). Deployed as its own Render
 * web service so Chromium's memory/crashes can never touch the chat API.
 *   GET  /health   -> 200 {ok:true}           (no auth, no info; used to wake the service)
 *   POST /render   -> {url}  Authorization: Bearer <RENDER_WORKER_SECRET>
 *                  <- 200 {finalUrl,status,html,truncated} | {error,code} with 400/401/403/502/503/504
 * The worker holds no database credentials and no tenant data; its only secret is the shared one.
 */
const http = require("node:http");
const crypto = require("node:crypto");

const digest = (s) => crypto.createHash("sha256").update(String(s)).digest();
const authOk = (header, secret) => {
  const m = String(header || "").match(/^Bearer (.+)$/);
  return !!m && crypto.timingSafeEqual(digest(m[1]), digest(secret));
};

const createServer = ({ secret, service }) => {
  if (!secret || secret.length < 16) throw new Error("RENDER_WORKER_SECRET must be set (16+ characters)");
  const send = (res, status, body) => { const s = JSON.stringify(body); res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(s) }); res.end(s); };
  const server = http.createServer(async (req, res) => {
    try {
      if ((req.method === "GET" || req.method === "HEAD") && req.url === "/health") return send(res, 200, { ok: true });
      if (req.method !== "POST" || req.url !== "/render") return send(res, 404, { error: "not found", code: "NOT_FOUND" });
      if (!authOk(req.headers.authorization, secret)) return send(res, 401, { error: "unauthorized", code: "UNAUTHORIZED" });
      let raw = "";
      for await (const c of req) { raw += c; if (raw.length > 4096) return send(res, 413, { error: "too large", code: "BAD_REQUEST" }); }
      let body; try { body = JSON.parse(raw); } catch { return send(res, 400, { error: "bad json", code: "BAD_REQUEST" }); }
      if (typeof body.url !== "string") return send(res, 400, { error: "url required", code: "BAD_REQUEST" });
      try { return send(res, 200, await service.render(body.url)); }
      catch (err) { return send(res, err.status || 500, { error: err.message, code: err.code || "ERROR" }); }
    } catch (err) { console.error("worker error:", err.message); if (!res.headersSent) send(res, 500, { error: "internal", code: "ERROR" }); }
  });
  // Render's proxy keeps connections open longer than Node's 5 s default, which shows up as sporadic 502s; and a client that
  // trickles its body must not hold a slot forever.
  server.keepAliveTimeout = 65000; server.headersTimeout = 66000; server.requestTimeout = 60000;
  return server;
};

module.exports = { createServer, authOk };
