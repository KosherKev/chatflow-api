/**
 * Guard against the fixed-port collisions that made the suite flaky: every test
 * file that boots server.js must let the OS pick the port (PORT=0) and reach it
 * through tests/helpers/serverPort.js. A pinned port is shared by whatever else
 * holds it (another file, another `npm test`), and socket tests then talk to the
 * wrong server and database.
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

test("no test file pins a fixed server PORT or builds socket URLs from one", () => {
  const dir = __dirname;
  const offenders = [];
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".test.js") && n !== path.basename(__filename))) {
    const src = fs.readFileSync(path.join(dir, f), "utf8");
    for (const m of src.matchAll(/process\.env\.PORT\s*=\s*([^;\n]+)/g)) {
      if (!m[1].trim().startsWith('"0"')) offenders.push(`${f}: ${m[0]}`);
    }
    if (/localhost:\$\{TEST_PORT\}`\s*,\s*\{|\bbase\s*=\s*`http:\/\/localhost:\$\{TEST_PORT\}/.test(src)) {
      offenders.push(`${f}: connects to TEST_PORT instead of serverPort()`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("supertest reaches our server even when a 127.0.0.1-only listener holds the same port", async () => {
  const http = require("node:http");
  const request = require("supertest");
  const ours = http.createServer((req, res) => res.end("ours"));
  await new Promise((r) => ours.listen(0, r)); // wildcard, as supertest / server.js do
  const port = ours.address().port;
  // Another local server on the same port number, loopback IPv4 only: macOS allows this, and
  // connections to 127.0.0.1:<port> then go to it instead of to us.
  const decoy = http.createServer((req, res) => { res.statusCode = 404; res.end("not found"); });
  const decoyBound = await new Promise((resolve) => {
    decoy.once("error", () => resolve(false));
    decoy.listen(port, "127.0.0.1", () => resolve(true));
  });
  try {
    const res = await request(ours).get("/");
    assert.equal(res.text, "ours", decoyBound ? "request was routed to the 127.0.0.1 listener" : "request did not reach our server");
  } finally {
    ours.close();
    if (decoyBound) decoy.close();
  }
});
