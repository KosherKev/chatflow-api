const { Server } = require("socket.io");
const jwt = require("jsonwebtoken");
const Agent = require("../models/Agent");
const Tenant = require("../models/Tenant");
const Conversation = require("../models/Conversation");
const Property = require("../models/Property");
const { isObjectIdString, originPermitted } = require("../utils/visitorSecurity");
const visitorHandler = require("./handlers/visitor.handler");
const agentHandler = require("./handlers/agent.handler");
const { tenantRoom, conversationRoom } = require("./rooms");

// Singleton so controllers can emit socket events without circular deps
let _io = null;
const getIO = () => _io;

/**
 * Initialise Socket.IO on top of the HTTP server.
 *
 * Authentication strategy:
 *  - Visitor sockets: pass visitorToken in handshake auth
 *  - Agent sockets:   pass their JWT access token in handshake auth
 *
 * Both are verified in the auth middleware before the connection is accepted.
 * Unrecognised or expired tokens cause an immediate disconnect.
 */
const initSocket = (httpServer) => {
  const io = new Server(httpServer, {
    // Visitor sockets connect from ANY customer site (the widget is embeddable
    // anywhere), so the long-polling fallback needs CORS open to any origin —
    // restricting it to CLIENT_URL broke polling on customer domains. Same
    // rationale as openCors for /api/v1/widget: authentication is a Bearer token in
    // the handshake `auth`, never a cookie, so no ambient credential is exposed
    // (hence credentials: false). Every connection still needs a valid token.
    cors: {
      origin: true,
      methods: ["GET", "POST"],
      credentials: false,
    },
    // Socket messages are short text (≤ 5,000 chars); attachments go through REST upload.
    // The default 1 MB frame limit lets a client make us buffer far more than that.
    maxHttpBufferSize: 64 * 1024,
    pingInterval: 25000,
    pingTimeout: 60000,
  });
  _io = io; // store singleton

  // ── Auth middleware ──────────────────────────────────────────────────────────
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      if (!token) return next(new Error("Authentication token required"));

      const decoded = jwt.verify(token, process.env.JWT_ACCESS_SECRET);
      // One-time tokens (reset/invite) share the access secret — never a session.
      if (decoded.purpose !== undefined) return next(new Error("Invalid token"));

      if (decoded.type === "visitor") {
        // The property's domain restriction (Pro) applies to the socket exactly as it
        // does to /widget/init and /widget/visitor — otherwise a restricted widget's
        // token would work from any site. Same Origin/Referer rule, same plan gating.
        if (!isObjectIdString(decoded.propertyId)) return next(new Error("Invalid token"));
        const property = await Property.findById(decoded.propertyId).select("tenantId domain isActive settings.domainRestrictionEnabled settings.allowedDomains");
        if (!property || !property.isActive) return next(new Error("Widget not found"));
        const h = socket.handshake.headers || {};
        if (!(await originPermitted(property, { origin: h.origin, referer: h.referer }))) {
          return next(new Error("This widget is not authorized for this domain"));
        }
        // Visitor socket
        socket.socketType = "visitor";
        socket.visitorId = decoded.visitorId;
        socket.propertyId = decoded.propertyId;
        return next();
      }

      if (decoded.type === "agent") {
        const agent = await Agent.findById(decoded.id).select("+tokenVersion");
        if (!agent || agent.status !== "active") {
          return next(new Error("Agent account not found or inactive"));
        }
        if (agent.tokenVersion !== decoded.tokenVersion) {
          return next(new Error("Session expired"));
        }
        socket.socketType = "agent";
        socket.agentId = agent._id.toString();
        socket.tenantId = agent.tenantId.toString();
        socket.agentRole = agent.role;
        socket.agentName = agent.name;
        return next();
      }

      if (decoded.type === "tenant") {
        // Owner logging in via dashboard with their tenant token
        // Resolve their owner Agent record so they can interact as an agent
        const tenant = await Tenant.findById(decoded.id).select("+tokenVersion");
        if (!tenant || !tenant.isActive) {
          return next(new Error("Tenant account not found or inactive"));
        }
        if (tenant.tokenVersion !== decoded.tokenVersion) {
          return next(new Error("Session expired"));
        }
        const ownerAgent = await Agent.findOne({
          tenantId: tenant._id,
          role: "owner",
          status: "active",
        });
        if (!ownerAgent) return next(new Error("Owner agent record not found"));

        socket.socketType = "agent";
        socket.agentId = ownerAgent._id.toString();
        socket.tenantId = tenant._id.toString();
        socket.agentRole = "owner";
        socket.agentName = ownerAgent.name;
        return next();
      }

      return next(new Error("Invalid token type"));
    } catch (err) {
      if (err.name === "TokenExpiredError") return next(new Error("Token expired"));
      return next(new Error("Invalid token"));
    }
  });

  // ── Connection handler ───────────────────────────────────────────────────────
  io.on("connection", (socket) => {
    if (socket.socketType === "visitor") {
      visitorHandler(io, socket);
    } else if (socket.socketType === "agent") {
      agentHandler(io, socket);
    }

    // ── Disconnect ─────────────────────────────────────────────────────────────
    socket.on("disconnect", async () => {
      if (socket.socketType === "agent" && socket.agentId) {
        try {
          await Agent.findByIdAndUpdate(socket.agentId, {
            isOnline: false,
            lastSeen: new Date(),
          });

          // Notify other agents on the tenant that this agent went offline
          socket.to(tenantRoom(socket.tenantId)).emit("agent:offline", {
            agentId: socket.agentId,
            tenantId: socket.tenantId,
            lastSeen: new Date(),
          });

          // Part A: Broadcast to all open/pending conversation rooms for this tenant (visitor side)
          Conversation.find({
            tenantId: socket.tenantId,
            status: { $in: ["pending", "open"] },
          })
            .select("_id")
            .lean()
            .then((convos) => {
              convos.forEach((convo) => {
                io.to(conversationRoom(convo._id.toString())).emit(
                  "agent:status_change",
                  { isOnline: false }
                );
              });
            })
            .catch((err) =>
              console.error("Disconnect status_change broadcast error:", err)
            );
        } catch (err) {
          console.error("Disconnect handler error:", err.message);
        }
      }
    });
  });

  return io;
};

module.exports = initSocket;
module.exports.getIO = getIO;
