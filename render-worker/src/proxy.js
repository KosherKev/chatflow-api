/**
 * The ONLY way Chromium reaches the network: a local forward proxy that applies the
 * same SSRF rules as the API's safeFetch. Chromium is started with --proxy-server
 * pointing here and with loopback NOT bypassed, so every request (page, script, XHR,
 * websocket) passes through. Each connection is made to the exact address that the
 * validating lookup approved, so DNS rebinding between "check" and "connect" can't happen.
 * Only ports 80/443; private, loopback, link-local and metadata addresses are refused.
 * `guard` (allowIps/allowAnyPort/dnsLookup) exists for tests only.
 */
const http = require("node:http");
const net = require("node:net");
const { assertPublicUrl, makeSafeLookup } = require("../../src/services/knowledge/safeFetch");

const createProxy = ({ guard = {}, maxBytes = 15 * 1024 * 1024, idleMs = 20000 } = {}) => {
  const lookup = makeSafeLookup({ dnsLookup: guard.dnsLookup, allowIps: guard.allowIps || [] });
  const meter = { bytes: 0, sockets: new Set() };
  const track = (s) => {
    meter.sockets.add(s); s.on("close", () => meter.sockets.delete(s));
    s.setTimeout(idleMs, () => s.destroy());
    s.on("data", (c) => { meter.bytes += c.length; if (meter.bytes > maxBytes) s.destroy(); });
  };
  const refuse = (res, code, msg) => { res.writeHead(code, { "content-type": "text/plain", connection: "close" }); res.end(msg); };

  const server = http.createServer((req, res) => {
    let target;
    try { target = assertPublicUrl(req.url, guard); } catch { return refuse(res, 403, "blocked"); }
    if (target.protocol !== "http:") return refuse(res, 400, "http only");
    const headers = { ...req.headers }; delete headers["proxy-connection"]; delete headers.connection;
    const out = http.request({ host: target.hostname, port: target.port || 80, path: target.pathname + target.search, method: req.method, headers, lookup, agent: false, timeout: idleMs }, (r) => {
      res.writeHead(r.statusCode, r.headers); track(r); r.pipe(res);
      r.on("close", () => { if (!r.complete) res.destroy(); }); // cut off (byte cap / idle): don't leave the client waiting
    });
    out.on("timeout", () => out.destroy());
    out.on("error", () => { if (!res.headersSent) refuse(res, 502, "upstream error"); else res.destroy(); });
    req.pipe(out);
  });

  server.on("connect", (req, clientSocket, head) => {
    let target;
    try { target = assertPublicUrl(`https://${req.url}`, guard); } catch { clientSocket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n"); return; }
    let established = false;
    const upstream = net.connect({ host: target.hostname, port: Number(target.port || 443), lookup }, () => {
      established = true;
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSocket); clientSocket.pipe(upstream);
    });
    track(upstream); track(clientSocket);
    upstream.on("error", () => { if (!established) clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n"); else clientSocket.destroy(); });
    clientSocket.on("error", () => upstream.destroy());
  });
  server.on("clientError", (_e, s) => s.destroy());

  return {
    meter,
    resetMeter() { meter.bytes = 0; },
    killAll() { for (const s of meter.sockets) s.destroy(); },
    listen: () => new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port))),
    close: () => new Promise((r) => { for (const s of meter.sockets) s.destroy(); server.closeAllConnections?.(); server.close(r); }),
  };
};

module.exports = { createProxy };
