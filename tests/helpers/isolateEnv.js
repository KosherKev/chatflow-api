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
