// Local dev harness: in-memory Mongo + fake AI + a seeded Pro tenant, to drive the real widget in a browser.
//   SITE_DIR=<dir with index.html loading harness-config.js + http://localhost:58760/widget/chatflow.js>
//   node --import ./tests/helpers/isolateEnv.js tests/dev/widget-harness.js   
const path = require("node:path");
const fs = require("node:fs");
const { MongoMemoryServer } = require("mongodb-memory-server");
const PORT = 58760;
Object.assign(process.env, {
  NODE_ENV: "development", PORT: String(PORT), CLIENT_URL: "http://localhost:" + PORT,
  JWT_ACCESS_SECRET: "dev-access", JWT_REFRESH_SECRET: "dev-refresh", JWT_ACCESS_EXPIRES: "15m", JWT_REFRESH_EXPIRES: "7d",
  APP_URL: "http://localhost:" + PORT, APP_NAME: "ChatFlow", AI_MIN_INTERVAL_MS: "0", GEMINI_API_KEY: "",
  EMAIL_SERVICE_URL: "http://127.0.0.1:1", EMAIL_API_KEY: "x", TRUST_PROXY: "loopback",
  RATE_LIMIT_AUTH_MAX: "1000", RATE_LIMIT_GENERAL_MAX: "1000",
});
(async () => {
  const mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  process.env.MONGO_URI = mongod.getUri("chatflow_widget_dev");
  const { app } = require(path.join(__dirname, "..", "..", "server.js"));
  const request = require("supertest");
  const mongoose = require("mongoose");
  await new Promise((r) => (mongoose.connection.readyState === 1 ? r() : mongoose.connection.once("connected", r)));
  await new Promise((r) => setTimeout(r, 300));
  const { createFakeAi } = require("../helpers/fakeAi");
  const fakeAi = createFakeAi();
  require("../../src/services/aiReplyService").setAdapter(fakeAi);
  const reg = await request(app).post("/api/v1/auth/register").send({ name: "Owner", email: "owner@example.test", password: "correcthorse1" });
  const token = reg.body.data.accessToken, tenantId = reg.body.data.tenant._id;
  await require("../../src/models/Tenant").findByIdAndUpdate(tenantId, { plan: "pro", planExpiresAt: new Date(Date.now() + 30 * 864e5), aiReplyCredits: 50 });
  const pr = await request(app).post("/api/v1/properties").set("Authorization", `Bearer ${token}`).send({ name: "Osu Shop" });
  const property = pr.body.data.property;
  await require("../../src/models/Property").findByIdAndUpdate(property._id, { "settings.aiAutoReply.enabled": true });
  await request(app).post(`/api/v1/properties/${property._id}/knowledge/text`).set("Authorization", `Bearer ${token}`)
    .send({ title: "FAQ", content: "Our shop in Osu is open Monday to Saturday from 9am to 6pm. Closed on Sundays." });
  fs.writeFileSync(path.join(process.env.SITE_DIR || __dirname, "harness-config.js"), `window.ChatFlowConfig={widgetId:"${property.widgetId}"};`);
  console.log("READY http://localhost:" + PORT + "/widget/harness.html owner token:" + token.slice(0, 8) + "…");
})();
