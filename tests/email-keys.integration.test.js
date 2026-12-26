/**
 * Part C step 2: emailKey / emailVerified on Tenant + Agent, partial unique indexes, and the
 * dry-run-by-default backfill script. Model-level (no HTTP server).
 */
const test = require("node:test");
const assert = require("node:assert/strict");
const { MongoMemoryServer } = require("mongodb-memory-server");

let mongod, mongoose, Tenant, Agent, backfill;

test.before(async () => {
  mongod = await MongoMemoryServer.create({ binary: { version: "6.0.14" } });
  mongoose = require("mongoose");
  await mongoose.connect(mongod.getUri("chatflow_emailkeys_test"));
  Tenant = require("../src/models/Tenant");
  Agent = require("../src/models/Agent");
  backfill = require("../scripts/backfill-email-keys");
  await Tenant.init();
  await Agent.init();
});
test.after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

const mk = (email) => Tenant.create({ name: "T", email, password: "correcthorse1" });
const raw = (coll, doc) => mongoose.connection.collection(coll).insertOne(doc);

test("new tenants and agents get emailKey, start unverified, and keep the typed address", async () => {
  const t = await mk("Ab.Cd+x@Gmail.com");
  assert.equal(t.email, "ab.cd+x@gmail.com");
  assert.equal(t.emailKey, "abcd@gmail.com");
  assert.equal(t.emailVerified, false);
  const a = await Agent.create({ tenantId: t._id, name: "O", email: t.email, role: "owner", status: "active" });
  assert.equal(a.emailKey, "abcd@gmail.com");
  const y = await mk("john-smith@yahoo.com");
  assert.equal(y.emailKey, "john-smith@yahoo.com");
  assert.ok(!("emailKeyHash" in t.toSafeObject()));
});

test("unique index on emailKey: Gmail variants collide, other providers do not; agents are per tenant", async () => {
  await mk("dup.one@gmail.com");
  await assert.rejects(mk("dupone+z@googlemail.com"), /duplicate key|E11000/);
  await mk("dup.one@yahoo.com");
  const t1 = await mk("own.1@example.test"), t2 = await mk("own.2@example.test");
  await Agent.create({ tenantId: t1._id, name: "A", email: "shared@example.test" });
  await Agent.create({ tenantId: t2._id, name: "A", email: "shared@example.test" });
  await assert.rejects(Agent.create({ tenantId: t1._id, name: "A", email: "Shared@Example.test" }), /duplicate key|E11000/);
});

test("partial index: legacy rows without emailKey never collide with each other", async () => {
  await raw("tenants", { name: "L1", email: "legacy1@x.test", password: "x" });
  await raw("tenants", { name: "L2", email: "legacy2@x.test", password: "x" });
  assert.equal(await Tenant.countDocuments({ emailKey: { $exists: false } }) >= 2, true);
});

test("backfill: dry run writes nothing; --apply sets keys + unverified; collisions skipped; idempotent", async () => {
  await mongoose.connection.dropDatabase();
  await Tenant.syncIndexes(); await Agent.syncIndexes();
  const db = mongoose.connection.db;
  const tid = new mongoose.Types.ObjectId();
  await raw("tenants", { name: "A", email: "bf.one@gmail.com", password: "x" });
  await raw("tenants", { name: "B", email: "bfone@gmail.com", password: "x" });        // collides with A once keyed
  await raw("tenants", { name: "C", email: "john-smith@yahoo.com", password: "x" });
  await raw("tenants", { name: "D", email: "keyed@x.test", emailKey: "keyed@x.test", password: "x" });
  await raw("agents", { tenantId: tid, name: "g", email: "Ag@x.test", role: "agent" });

  const before = JSON.stringify(await db.collection("tenants").find().toArray());
  const dry = await backfill.run(db, { apply: false });
  assert.equal(JSON.stringify(await db.collection("tenants").find().toArray()), before, "dry run must not write");
  assert.equal(dry.tenants.total, 4);
  assert.equal(dry.tenants.alreadyKeyed, 1);
  assert.equal(dry.tenants.skippedCollisions, 2);
  assert.equal(dry.tenants.wouldSet, 1);
  assert.equal(dry.agents.wouldSet, 1);
  assert.ok(dry.tenants.samples.every((s) => /^\w\*\*\*@\w\*\*\*\.\w+$/.test(s)), "samples are masked");

  const applied = await backfill.run(db, { apply: true });
  assert.equal(applied.tenants.applied, 1);
  const c = await db.collection("tenants").findOne({ name: "C" });
  assert.equal(c.emailKey, "john-smith@yahoo.com");
  assert.equal(c.emailVerified, false);
  assert.equal((await db.collection("agents").findOne({})).emailKey, "ag@x.test");
  assert.equal((await db.collection("tenants").findOne({ name: "A" })).emailKey, undefined, "collisions are left alone");
  const again = await backfill.run(db, { apply: true });
  assert.equal(again.tenants.applied ?? 0, 0);
});

test("backfill plan: invalid addresses are counted, not keyed", () => {
  const p = backfill.plan([{ _id: 1, email: "nope" }, { _id: 2, email: "ok@x.test" }], "tenant");
  assert.equal(p.invalid, 1);
  assert.equal(p.toSet.length, 1);
});
