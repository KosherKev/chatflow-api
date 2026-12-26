/**
 * Preloaded into every test process (package.json "test": --import). dotenv never
 * overrides a variable that is already set, so blanking these here keeps a
 * developer's real .env credentials for external services out of the tests.
 * Without it, real INLET_ or TELEMETRY_ credentials in .env made every test file send real audit
 * events/alerts to the live inlet product and boot the real flag client.
 * Tests that need one of these set it explicitly (e.g. to a fake server's URL).
 */
for (const key of ["INLET_SECRET_KEY", "INLET_PRODUCT_ID", "INLET_API_URL", "TELEMETRY_COLLECTOR_URL", "TELEMETRY_API_KEY"]) {
  process.env[key] = "";
}

// The Helply replies poller only runs in tests that start it themselves.
process.env.HELPLY_REPLIES_POLL = "false";

// Test servers listen on OS-assigned ports (supertest's per-request server, server.js with
// PORT=0). Node binds those to the wildcard address, and supertest hard-codes
// http://127.0.0.1:<port>. A listener bound to 127.0.0.1 only can share a port number with a
// wildcard listener, and then connections to 127.0.0.1:<port> go to THAT server, not ours. Plenty
// of such servers run on a dev machine (Claude Code's own loopback servers answer every unknown
// request with a plain-text `404 not found`), and the tests saw it as a register / create call
// that "failed" at random. Nothing but a wildcard listener can answer on [::1]:<port> for a port
// we hold on the wildcard address, so aim supertest there.
const Test = require("supertest/lib/test");
const serverAddress = Test.prototype.serverAddress;
Test.prototype.serverAddress = function (app, path) {
  return serverAddress.call(this, app, path).replace("://127.0.0.1:", "://[::1]:");
};
