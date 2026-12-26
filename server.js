require("dotenv").config();
const http = require("http");
const express = require("express");
const helmet = require("helmet");
const morgan = require("morgan");
const connectDB = require("./src/config/db");
const initSocket = require("./src/socket/index");
const path = require("path");
const { restrictedCors, openCors } = require("./src/config/cors");
const { generalLimiter } = require("./src/middleware/rateLimiter");

const app = express();
const httpServer = http.createServer(app);

// AI auto-reply provider (Phase A5): installed only when GEMINI_API_KEY is set; until then
// the AI never replies. See src/services/ai/geminiAdapter.js.
require("./src/services/ai/geminiAdapter").installGemini();

// ─── Connect Database ─────────────────────────────────────────────────────────
connectDB();

// ─── Trust Proxy ──────────────────────────────────────────────────────────────
// Render.com terminates TLS/HTTP at its own edge and forwards to this app over
// a single network hop, setting X-Forwarded-For. Trusting exactly 1 hop lets
// express (and express-rate-limit's per-IP keying) resolve the real client IP
// instead of always seeing Render's proxy IP, which would otherwise collapse
// every visitor into one shared rate-limit bucket. Configurable via
// TRUST_PROXY for other deploy targets (true/false/loopback/<hop count>/CIDR),
// mirroring the parsing convention used in Texify's src/config/index.js.
const resolveTrustProxy = () => {
  const raw = process.env.TRUST_PROXY?.trim().toLowerCase();
  if (!raw) return 1; // default: trust exactly one hop (Render.com's edge proxy)
  if (["true", "yes"].includes(raw)) return true;
  if (["false", "no"].includes(raw)) return false;
  if (raw === "loopback") return "loopback";
  const num = Number(raw);
  if (!Number.isNaN(num)) return num;
  return process.env.TRUST_PROXY; // custom CIDR/IP string
};
app.set("trust proxy", resolveTrustProxy());

// ─── Middleware ───────────────────────────────────────────────────────────────
app.use(helmet());
// Conduit webhook: raw body (HMAC is over the exact bytes) — must precede express.json().
app.post(
  "/api/v1/webhooks/conduit",
  express.raw({ type: "*/*", limit: "100kb" }),
  require("./src/controllers/conduitWebhook.controller").handleConduitWebhook
);
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(morgan(process.env.NODE_ENV === "development" ? "dev" : "combined"));
// Central request logs (@bevingh/telemetry → central-logging-service). No-op unless
// TELEMETRY_COLLECTOR_URL + TELEMETRY_API_KEY are set; credentials redacted, no bodies.
app.use(require("./src/services/telemetry.service").requestLogger());

// ─── Static Files (Widget Snippet) ───────────────────────────────────────────
// No-cache headers so widget updates are picked up immediately by browsers/CDNs
//
// The widget script is embedded on ARBITRARY customer sites, and the snippet loads it
// with `crossorigin="anonymous"` (CORS mode). So this public, credential-less asset
// must be readable cross-origin: Access-Control-Allow-Origin: * (safe — no cookies or
// secrets involved, it's the same file every visitor downloads anyway) and
// Cross-Origin-Resource-Policy: cross-origin, overriding Helmet's default of
// same-origin, which otherwise blocks the load even without CORS mode.
app.use("/widget", (req, res, next) => {
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
  next();
}, express.static("public/widget"));

// Crawler rules
app.get("/robots.txt", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "robots.txt"));
});

// Accept-invite page
app.get("/accept-invite", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "accept-invite.html"));
});

// ─── Health Check ─────────────────────────────────────────────────────────────
app.get("/health", (req, res) => {
  res.json({
    status: "ok",
    service: "ChatFlow API",
    version: "1.0.0",
    timestamp: new Date().toISOString(),
  });
});

// ─── API Routes ───────────────────────────────────────────────────────────────
// CORS policy per mount:
//   restrictedCors — real allowlist (CLIENT_URL). Auth, tenant, agents,
//     conversations, messages, properties: not meant to be called from
//     arbitrary customer domains.
//   openCors — any origin, no credentials. Widget + upload: must work from
//     any customer domain by design (embeddable-anywhere is the product's
//     core value prop), and both are Bearer-token authenticated so an open
//     origin doesn't expose any ambient/cookie-based credential. Upload is
//     included because the widget snippet calls POST /api/v1/upload directly,
//     cross-origin, from the visitor's browser (verified in public/widget/chatflow.js).
// generalLimiter is mounted on every router; authLimiter is additionally
// layered onto the 5 specific auth-adjacent routes inside their own route files.
app.use("/api/v1/auth", restrictedCors, generalLimiter, require("./src/routes/auth.routes"));
app.use("/api/v1/tenant", restrictedCors, generalLimiter, require("./src/routes/tenant.routes"));
app.use("/api/v1/properties", restrictedCors, generalLimiter, require("./src/routes/property.routes"));
app.use("/api/v1/agents", restrictedCors, generalLimiter, require("./src/routes/agent.routes"));
app.use("/api/v1/widget", openCors, generalLimiter, require("./src/routes/widget.routes"));
app.use("/api/v1/conversations", restrictedCors, generalLimiter, require("./src/routes/conversation.routes"));
app.use("/api/v1/messages", restrictedCors, generalLimiter, require("./src/routes/message.routes"));
app.use("/api/v1/billing", restrictedCors, generalLimiter, require("./src/routes/billing.routes"));
// Scheduler-triggered jobs (cron-job.org) — x-cron-secret, see cronAuth.middleware.
app.use("/api/v1/cron", restrictedCors, generalLimiter, require("./src/routes/cron.routes"));
app.use("/api/v1/admin", restrictedCors, generalLimiter, require("./src/routes/admin.routes"));
app.use("/api/v1/upload", openCors, generalLimiter, require("./src/routes/upload.routes"));
// Internal, server-to-server only (federated-login handoff from Texify's api
// backend). Protected by internalAuth (shared-secret header), not CORS — a
// browser is never the caller here, so no restrictedCors/openCors is applied.
app.use("/api/v1/internal", generalLimiter, require("./src/routes/internal.routes"));

// ─── 404 Handler ─────────────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({
    status: "error",
    message: `Route ${req.method} ${req.originalUrl} not found`,
  });
});

// ─── Global Error Handler ─────────────────────────────────────────────────────
app.use((err, req, res, next) => {
  console.error("Unhandled error:", err);
  res.status(err.status || 500).json({
    status: "error",
    message: process.env.NODE_ENV === "development" ? err.message : "Internal server error",
  });
});

// ─── inlet feature flags (no-op unless INLET_SECRET_KEY/INLET_PRODUCT_ID set) ─
// Not awaited: until the first fetch lands, flags answer with their fallbacks.
require("./src/services/inlet.service").startFlags();

// ─── Init Socket.IO ───────────────────────────────────────────────────────────
const io = initSocket(httpServer);
// Replies written in Helply are polled in (no-op for properties without Helply).
require("./src/services/helplyReplies.service").start(io);

// ─── Start Server ─────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 5000;
httpServer.listen(PORT, () => {
  console.log(`🚀 ChatFlow API running on port ${PORT} [${process.env.NODE_ENV}]`);
  console.log(`⚡ Socket.IO ready`);
});

module.exports = { app, io, httpServer };
