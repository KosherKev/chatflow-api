/** Domain restriction: several domains and wildcard patterns. */
const test = require("node:test");
const assert = require("node:assert/strict");
const { hostAllowed, normalizeAllowedEntry } = require("../src/utils/visitorSecurity");

const from = (host) => ({ origin: `https://${host}` });

test("several domains: any one of them passes; plain entries keep covering subdomains", () => {
  const list = ["example.com", "https://Other.test:8080/path", "campus.vercel.app"];
  for (const h of ["example.com", "shop.example.com", "other.test", "campus.vercel.app"]) assert.ok(hostAllowed(list, from(h)), h);
  for (const h of ["evil.com", "example.com.evil.com", "notexample.com", "other.vercel.app"]) assert.ok(!hostAllowed(list, from(h)), h);
  assert.ok(!hostAllowed(list, {}), "no Origin/Referer is refused");
  assert.ok(hostAllowed(list, { referer: "https://example.com/page" }));
});

test("*.domain means subdomains only", () => {
  assert.ok(hostAllowed(["*.example.com"], from("a.example.com")));
  assert.ok(hostAllowed(["*.example.com"], from("a.b.example.com")));
  for (const h of ["example.com", "evilexample.com", "example.com.evil.test"]) assert.ok(!hostAllowed(["*.example.com"], from(h)), h);
});

test("partial-label wildcard matches preview deployments only", () => {
  const list = ["myapp-*.vercel.app"];
  assert.ok(hostAllowed(list, from("myapp-git-main-kev.vercel.app")));
  for (const h of ["myapp.vercel.app", "other-app.vercel.app", "myapp-x.evil.vercel.app", "myapp-x.vercel.app.evil.test"]) assert.ok(!hostAllowed(list, from(h)), h);
});

test("unsafe or malformed patterns are rejected", () => {
  for (const bad of ["*", "*.com", "*.co.uk", "*.vercel.app", "*.onrender.com", "a*.vercel.app", "example.*", "foo.*.com", "has space.com", "user@host.com", "", null, 5]) {
    assert.equal(normalizeAllowedEntry(bad), null, String(bad));
    assert.ok(!hostAllowed([bad], from("anything.vercel.app")), String(bad));
  }
  assert.equal(normalizeAllowedEntry("HTTPS://WWW.Example.com/x?y"), "www.example.com");
  assert.equal(normalizeAllowedEntry("*.Example.com"), "*.example.com");
});
