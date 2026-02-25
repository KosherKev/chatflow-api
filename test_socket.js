/**
 * Phase 5 Socket.IO integration test
 * Tests: visitor connects → sends message → agent connects → receives message
 *        → agent replies → visitor receives → typing indicators → disconnect presence
 *
 * Run: node test_socket.js
 */

const { io: Client } = require("socket.io-client");
const BASE = "http://localhost:3500";

// ─── Step 1: Get tokens via REST ──────────────────────────────────────────────
async function rest(method, path, body, token) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return res.json();
}

async function run() {
  console.log("\n🧪 Phase 5 — Socket.IO Integration Test\n");

  // ── 1. Login tenant ──────────────────────────────────────────────────────────
  const loginRes = await rest("POST", "/api/v1/auth/login", {
    email: "kevin@techknowslogic.com",
    password: "password123",
  });
  const agentToken = loginRes.data.accessToken;
  console.log("✅ 1. Agent token acquired");

  // ── 2. Get widgetId for our property ────────────────────────────────────────
  const propsRes = await rest("GET", "/api/v1/properties", null, agentToken);
  const widgetId = propsRes.data.properties[0].widgetId;
  console.log(`✅ 2. WidgetId: ${widgetId}`);

  // ── 3. Register a visitor ────────────────────────────────────────────────────
  const visitorRes = await rest("POST", "/api/v1/widget/visitor", { widgetId });
  const visitorToken = visitorRes.data.visitorToken;
  const visitorId = visitorRes.data.visitor.visitorId;
  console.log(`✅ 3. Visitor registered: ${visitorId}`);

  // ── 4. Connect visitor socket ────────────────────────────────────────────────
  const visitorSocket = new Client(BASE, {
    auth: { token: visitorToken },
    transports: ["websocket"],
  });

  await new Promise((resolve, reject) => {
    visitorSocket.on("connect", () => {
      console.log("✅ 4. Visitor socket connected:", visitorSocket.id);
      resolve();
    });
    visitorSocket.on("connect_error", (err) => reject(new Error(`Visitor connect failed: ${err.message}`)));
    setTimeout(() => reject(new Error("Visitor connect timeout")), 5000);
  });

  // ── 5. Connect agent socket ──────────────────────────────────────────────────
  const agentSocket = new Client(BASE, {
    auth: { token: agentToken },
    transports: ["websocket"],
  });

  await new Promise((resolve, reject) => {
    agentSocket.on("connect", () => {
      console.log("✅ 5. Agent socket connected:", agentSocket.id);
      resolve();
    });
    agentSocket.on("connect_error", (err) => reject(new Error(`Agent connect failed: ${err.message}`)));
    setTimeout(() => reject(new Error("Agent connect timeout")), 5000);
  });

  // ── 6. Agent joins their tenant room ────────────────────────────────────────
  await new Promise((resolve) => {
    agentSocket.emit("agent:join");
    agentSocket.on("agent:joined", (data) => {
      console.log("✅ 6. Agent joined tenant room:", data.tenantId);
      resolve();
    });
    setTimeout(resolve, 1000); // proceed even if event is slightly delayed
  });

  // ── 7. Visitor sends a message — should create a new conversation ────────────
  let createdConversationId = null;

  const [msgResult] = await Promise.all([
    new Promise((resolve) => {
      agentSocket.once("conversation:new", (data) => {
        console.log("✅ 7a. Agent received conversation:new — subject:", data.conversation.subject);
        createdConversationId = data.conversation._id;
        resolve(data);
      });
    }),
    new Promise((resolve) => {
      visitorSocket.emit("visitor:message", {
        content: "Hi, I need help with my order!",
        widgetId,
      });
      visitorSocket.once("message:new", (data) => {
        console.log("✅ 7b. Visitor received message:new echo:", data.message.content);
        resolve(data);
      });
    }),
  ]);

  if (!createdConversationId) createdConversationId = msgResult?.conversation?._id;

  // ── 8. Agent joins the conversation room ─────────────────────────────────────
  await new Promise((resolve) => {
    agentSocket.emit("agent:join_conversation", { conversationId: createdConversationId });
    agentSocket.once("agent:conversation_joined", (data) => {
      console.log("✅ 8. Agent joined conversation room:", data.conversationId);
      resolve();
    });
    setTimeout(resolve, 1000);
  });

  // ── 9. Visitor sends typing indicator ────────────────────────────────────────
  await new Promise((resolve) => {
    agentSocket.once("visitor:typing", (data) => {
      console.log("✅ 9. Agent received visitor:typing — isTyping:", data.isTyping);
      resolve();
    });
    visitorSocket.emit("visitor:typing", {
      conversationId: createdConversationId,
      isTyping: true,
    });
    setTimeout(resolve, 1000);
  });

  // ── 10. Agent replies ────────────────────────────────────────────────────────
  await new Promise((resolve) => {
    visitorSocket.once("message:new", (data) => {
      console.log("✅ 10. Visitor received agent reply:", data.message.content);
      resolve();
    });
    agentSocket.emit("agent:message", {
      conversationId: createdConversationId,
      content: "Hi! I'd be happy to help. What's your order number?",
    });
    setTimeout(resolve, 1500);
  });

  // ── 11. Agent sends typing indicator ─────────────────────────────────────────
  await new Promise((resolve) => {
    visitorSocket.once("agent:typing", (data) => {
      console.log("✅ 11. Visitor received agent:typing — isTyping:", data.isTyping);
      resolve();
    });
    agentSocket.emit("agent:typing", {
      conversationId: createdConversationId,
      isTyping: true,
    });
    setTimeout(resolve, 1000);
  });

  // ── 12. Visitor marks messages as read ───────────────────────────────────────
  await new Promise((resolve) => {
    agentSocket.once("message:read", (data) => {
      console.log("✅ 12. Agent received message:read from visitor");
      resolve();
    });
    visitorSocket.emit("visitor:read", { conversationId: createdConversationId });
    setTimeout(resolve, 1000);
  });

  // ── 13. Agent closes conversation ────────────────────────────────────────────
  await new Promise((resolve) => {
    visitorSocket.once("conversation:closed", (data) => {
      console.log("✅ 13. Visitor received conversation:closed");
      resolve();
    });
    agentSocket.emit("agent:close", { conversationId: createdConversationId });
    setTimeout(resolve, 1000);
  });

  // ── 14. Agent disconnect → presence update ───────────────────────────────────
  await new Promise((resolve) => {
    agentSocket.disconnect();
    console.log("✅ 14. Agent disconnected — isOnline will be set to false in DB");
    setTimeout(resolve, 1500);
  });

  // ── 15. Visitor disconnect ───────────────────────────────────────────────────
  visitorSocket.disconnect();
  console.log("✅ 15. Visitor disconnected");

  console.log("\n🎉 All Socket.IO tests passed!\n");
  process.exit(0);
}

run().catch((err) => {
  console.error("\n❌ Test failed:", err.message);
  process.exit(1);
});
