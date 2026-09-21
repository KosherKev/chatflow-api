/**
 * A fake Gemini REST endpoint for adapter tests (AI plan A5). Speaks the
 * generateContent shape and records every request (path, headers, body) so
 * tests can assert exactly what would be sent to Google.
 */
const http = require("node:http");

const createFakeGemini = ({ apiKey = "AIzaFakeKeyForTests_1234567890abcdef" } = {}) => {
  const requests = [];
  let next = null; // (req) => [status, body|string] | "hang"

  const server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      let body = {}; try { body = JSON.parse(data); } catch { /* keep {} */ }
      const rec = { method: req.method, url: req.url, headers: req.headers, body };
      requests.push(rec);
      if (req.headers["x-goog-api-key"] !== apiKey) {
        res.writeHead(403, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: { code: 403, message: `API key not valid: ${req.headers["x-goog-api-key"]}` } }));
      }
      const out = next ? next(rec) : [200, { candidates: [{ content: { parts: [{ text: "Default fake answer." }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 15, totalTokenCount: 135 } }];
      if (out === "hang") return; // never answer
      const [status, payload] = out;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(typeof payload === "string" ? payload : JSON.stringify(payload));
    });
  });

  return {
    apiKey, requests,
    /** Next responses are produced by fn(req) -> [status, body] | "hang". null resets. */
    respond(fn) { next = fn; },
    start: () => new Promise((r) => server.listen(0, "127.0.0.1", () => r(`http://127.0.0.1:${server.address().port}`))),
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
};

const answer = (text, extra = {}) => [200, { candidates: [{ content: { parts: [{ text }] }, finishReason: "STOP", ...extra }], usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 30 } }];

module.exports = { createFakeGemini, answer };
