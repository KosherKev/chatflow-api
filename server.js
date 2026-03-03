require("dotenv").config();
const http = require("http");
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const morgan = require("morgan");
const connectDB = require("./src/config/db");
const initSocket = require("./src/socket/index");
const path = require("path");

const app = express();
const httpServer = http.createServer(app);

// ─── Connect Database ─────────────────────────────────────────────────────────
connectDB();

// ─── Middleware ───────────────────────────────────────────────────────────────
app.use(helmet());
app.use(cors({
  origin: process.env.CLIENT_URL || "*",
  credentials: true,
}));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(morgan(process.env.NODE_ENV === "development" ? "dev" : "combined"));

// ─── Static Files (Widget Snippet) ───────────────────────────────────────────
// No-cache headers so widget updates are picked up immediately by browsers/CDNs
app.use("/widget", (req, res, next) => {
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  next();
}, express.static("public/widget"));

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
app.use("/api/v1/auth", require("./src/routes/auth.routes"));
app.use("/api/v1/tenant", require("./src/routes/tenant.routes"));
app.use("/api/v1/properties", require("./src/routes/property.routes"));
app.use("/api/v1/agents", require("./src/routes/agent.routes"));
app.use("/api/v1/widget", require("./src/routes/widget.routes"));
app.use("/api/v1/conversations", require("./src/routes/conversation.routes"));
app.use("/api/v1/messages", require("./src/routes/message.routes"));
app.use("/api/v1/upload", require("./src/routes/upload.routes"));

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

// ─── Init Socket.IO ───────────────────────────────────────────────────────────
const io = initSocket(httpServer);

// ─── Start Server ─────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 5000;
httpServer.listen(PORT, () => {
  console.log(`🚀 ChatFlow API running on port ${PORT} [${process.env.NODE_ENV}]`);
  console.log(`⚡ Socket.IO ready`);
});

module.exports = { app, io };
