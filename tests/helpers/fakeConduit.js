/**
 * A fake Conduit server for tests (Pass 3 / Phase 3.2). Implements just the
 * product-facing endpoints ChatFlow uses, per conduit/docs/integration-guide.md:
 * POST /api/v1/payments/initiate | /checkout | /:ref/submit-otp,
 * GET  /api/v1/payments/:ref/status, with Bearer auth and Idempotency-Key
 * de-duplication — plus helpers to sign and deliver webhooks like Conduit does
 * (X-Conduit-Signature = hex HMAC-SHA256 of the raw body).
 *
 * Failure modes: setMode("normal" | "otp" | "reject" | "providerError" | "down").
 */
const http = require("node:http");
const crypto = require("node:crypto");

const sign = (rawBody, secret) => crypto.createHmac("sha256", secret).update(rawBody).digest("hex");

const createFakeConduit = ({ apiKey, webhookSecret }) => {
  let mode = "normal";
  let seq = 0;
  const payments = new Map();      // ref -> { ref, amount, currency, status, metadata, ... }
  const byIdempotency = new Map(); // key -> response body
  const requests = [];             // every request received (for assertions)

  const send = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };

  const server = http.createServer((req, res) => {
    let data = "";
    req.on("data", (c) => (data += c));
    req.on("end", () => {
      let body = {};
      try { body = data ? JSON.parse(data) : {}; } catch { /* ignore */ }
      const rec = { method: req.method, path: req.url, headers: req.headers, body };
      requests.push(rec);

      if (req.headers.authorization !== `Bearer ${apiKey}`) return send(res, 401, { error: "Invalid API key" });
      if (mode === "down") return send(res, 503, { error: "Service unavailable" });

      const url = new URL(req.url, "http://x");
      const idem = req.headers["idempotency-key"];

      if (req.method === "POST" && (url.pathname === "/api/v1/payments/initiate" || url.pathname === "/api/v1/payments/checkout")) {
        if (mode === "reject") return send(res, 422, { error: "Invalid phone number" });
        // What real Conduit returns when Paystack refuses the charge (observed live).
        if (mode === "providerError") return send(res, 502, { error: "Payment provider error: Charge attempted", correlationId: "corr-fake-1" });
        if (idem && byIdempotency.has(idem)) return send(res, 200, byIdempotency.get(idem));
        const ref = `chatflow-20260921-${String(++seq).padStart(4, "0")}`;
        const isCharge = url.pathname.endsWith("/initiate");
        payments.set(ref, {
          ref, amount: body.amount, currency: body.currency, metadata: body.metadata,
          status: "processing", otp: isCharge && mode === "otp", kind: isCharge ? "momo" : "card",
        });
        const resp = isCharge
          ? { ref, status: mode === "otp" ? "otp_required" : "processing", providerRef: `psk-${ref}` }
          : { ref, checkoutUrl: `https://checkout.fake.test/${ref}` };
        if (idem) byIdempotency.set(idem, resp);
        return send(res, 200, resp);
      }

      const otpMatch = url.pathname.match(/^\/api\/v1\/payments\/([^/]+)\/submit-otp$/);
      if (req.method === "POST" && otpMatch) {
        if (body.otpCode !== "123456") return send(res, 422, { error: "Invalid OTP", code: "INVALID_OTP" });
        return send(res, 200, { status: "processing" });
      }

      const statusMatch = url.pathname.match(/^\/api\/v1\/payments\/([^/]+)\/status$/);
      if (req.method === "GET" && statusMatch) {
        const p = payments.get(decodeURIComponent(statusMatch[1]));
        if (!p) return send(res, 404, { error: "Not found" });
        return send(res, 200, {
          ref: p.ref, status: p.status, disbursementStatus: "not_required", providerRef: `psk-${p.ref}`,
          amount: p.amount, currency: p.currency, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        });
      }
      return send(res, 404, { error: "Not found" });
    });
  });

  return {
    start: () => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`))),
    close: () => new Promise((resolve) => server.close(resolve)),
    setMode: (m) => { mode = m; },
    requests,
    payments,
    lastCall: (pathEnd) => [...requests].reverse().find((r) => r.path.endsWith(pathEnd)),
    countCalls: (pathEnd) => requests.filter((r) => r.path.endsWith(pathEnd)).length,
    /** Mark a payment's provider-side outcome (what /status will then report). */
    setOutcome: (ref, status) => { payments.get(ref).status = status; },
    /** Build a signed webhook the way Conduit would deliver it. */
    webhook: (ref, { event = "payment.completed", amount, currency, secret = webhookSecret } = {}) => {
      const p = payments.get(ref);
      const raw = JSON.stringify({
        event, ref,
        status: event === "payment.completed" ? "completed" : "failed",
        amount: amount ?? p.amount, currency: currency ?? p.currency,
        disbursementStatus: "not_required", metadata: p.metadata,
      });
      return { raw, signature: sign(raw, secret) };
    },
    sign,
  };
};

module.exports = { createFakeConduit, sign };
