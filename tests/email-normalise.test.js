const test = require("node:test");
const assert = require("node:assert/strict");
const { storedEmail, canonicalEmail, legacyNormalize, maskEmail } = require("../src/utils/email");
const { analyse } = require("../scripts/measure-email-collisions");

test("canonicalEmail: Gmail dots, plus-tags, case and googlemail collapse to one key", () => {
  const k = "ab@gmail.com";
  for (const e of ["ab@gmail.com", "A.B@Gmail.com", "a.b+news@gmail.com", " a.b@googlemail.com ", "ab+x+y@GMAIL.COM"]) {
    assert.equal(canonicalEmail(e), k, e);
  }
});

test("canonicalEmail: non-Gmail keeps dots, tags and hyphens, only lower-cases", () => {
  assert.equal(canonicalEmail("A.B+x@Company.com"), "a.b+x@company.com");
  assert.equal(canonicalEmail("john-smith@yahoo.com"), "john-smith@yahoo.com");
  assert.notEqual(canonicalEmail("john-smith@yahoo.com"), canonicalEmail("john@yahoo.com"));
  assert.equal(canonicalEmail("a+b@outlook.com"), "a+b@outlook.com");
});

test("canonicalEmail: invalid input gives null", () => {
  for (const e of [null, undefined, 5, "", "nope", "@x.com", "a@", "a b@x.com", "+tag@gmail.com"]) {
    assert.equal(canonicalEmail(e), null, String(e));
  }
});

test("storedEmail only trims and lower-cases", () => {
  assert.equal(storedEmail("  A.B+x@Gmail.COM "), "a.b+x@gmail.com");
});

test("legacyNormalize documents today's validator behaviour (the disagreement)", () => {
  assert.equal(legacyNormalize("john-smith@yahoo.com"), "john@yahoo.com");
  assert.equal(legacyNormalize("a.b+x@gmail.com"), "ab@gmail.com");
  assert.equal(legacyNormalize("a.b@company.com"), "a.b@company.com");
});

test("maskEmail never reveals the full address", () => {
  const m = maskEmail("jane.doe@gmail.com");
  assert.equal(m, "j***@g***.com");
  assert.ok(!m.includes("jane"));
});

test("analyse counts collisions and unreachable accounts without exposing addresses", () => {
  const tenants = [
    { email: "ab@gmail.com" }, { email: "a.b@gmail.com" },   // collide; second is unreachable by login
    { email: "john-smith@yahoo.com" },                       // validator would look up john@yahoo.com
    { email: "ok@example.com" },
  ];
  const agents = [
    { email: "ab@gmail.com", tenantId: "t1", role: "owner" },
    { email: "ok@example.com", tenantId: "t2", role: "agent" },
    { email: "shared@example.com", tenantId: "t1", role: "agent" },
    { email: "shared@example.com", tenantId: "t2", role: "agent" },
  ];
  const r = analyse(tenants, agents);
  assert.equal(r.tenantCanonicalCollisions, 1);
  assert.equal(r.tenantsInCollisions, 2);
  assert.equal(r.tenantsUnreachableByLogin, 2);
  assert.equal(r.agentEmailAlsoTenant, 1);
  assert.equal(r.agentEmailInMultipleTenants, 1);
  assert.ok(r.samples.every((s) => !/ab@gmail|a\.b@gmail/.test(s)));
});
