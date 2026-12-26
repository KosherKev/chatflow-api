#!/usr/bin/env node
/**
 * Backfills `emailKey` (canonical comparison key) and `emailVerified: false` on Tenant and Agent
 * rows that predate them. DRY-RUN BY DEFAULT: prints counts only (addresses masked) and writes
 * nothing. Only Kevin runs `--apply`.
 *
 *   node scripts/backfill-email-keys.js            # dry run
 *   node scripts/backfill-email-keys.js --apply    # writes
 *
 * Reads MONGO_URI from the environment (or .env). Rows whose key would collide with another row
 * (tenants: any other tenant; agents: another agent of the same tenant) are SKIPPED and counted,
 * never merged or altered; the partial unique indexes would reject them. Existing users are
 * backfilled as UNVERIFIED; nothing here blocks anyone from logging in.
 * Idempotent: rows that already have an emailKey are left alone.
 */
const { canonicalEmail, maskEmail } = require("../src/utils/email");

/** Pure planning step (unit-tested). rows: [{_id, email, tenantId?, emailKey?}]. */
function plan(rows, scope) {
  const taken = new Map(); // scope key -> count of rows already holding it
  const scopeOf = (r) => (scope === "agent" ? `${r.tenantId}|` : "");
  for (const r of rows) if (r.emailKey) taken.set(scopeOf(r) + r.emailKey, (taken.get(scopeOf(r) + r.emailKey) || 0) + 1);
  const wanted = new Map();
  const out = { total: rows.length, alreadyKeyed: 0, invalid: 0, toSet: [], collisions: 0, samples: [] };
  for (const r of rows) {
    if (r.emailKey) { out.alreadyKeyed++; continue; }
    const key = canonicalEmail(r.email);
    if (!key) { out.invalid++; continue; }
    const k = scopeOf(r) + key;
    if (taken.has(k)) { out.collisions++; if (out.samples.length < 5) out.samples.push(maskEmail(r.email)); continue; }
    if (!wanted.has(k)) wanted.set(k, []);
    wanted.get(k).push({ id: r._id, key });
  }
  for (const list of wanted.values()) {
    if (list.length === 1) out.toSet.push(list[0]);
    else { out.collisions += list.length; }
  }
  return out;
}

async function run(db, { apply }) {
  const report = {};
  for (const [coll, scope] of [["tenants", "tenant"], ["agents", "agent"]]) {
    const rows = await db.collection(coll).find({}, { projection: { email: 1, tenantId: 1, emailKey: 1 } }).toArray();
    const p = plan(rows, scope);
    report[coll] = { total: p.total, alreadyKeyed: p.alreadyKeyed, wouldSet: p.toSet.length, skippedCollisions: p.collisions, skippedInvalid: p.invalid, samples: p.samples };
    if (apply && p.toSet.length) {
      const res = await db.collection(coll).bulkWrite(
        p.toSet.map((u) => ({ updateOne: { filter: { _id: u.id, emailKey: { $exists: false } }, update: { $set: { emailKey: u.key, emailVerified: false } } } })),
        { ordered: false }
      );
      report[coll].applied = res.modifiedCount;
    }
    if (apply) {
      // Existing rows without the flag are unverified (a missing value already reads as false).
      const r2 = await db.collection(coll).updateMany({ emailVerified: { $exists: false } }, { $set: { emailVerified: false } });
      report[coll].flagSet = r2.modifiedCount;
    }
  }
  return report;
}

async function main() {
  require("dotenv").config();
  const apply = process.argv.includes("--apply");
  const mongoose = require("mongoose");
  if (!process.env.MONGO_URI) { console.error("MONGO_URI is not set"); process.exit(2); }
  await mongoose.connect(process.env.MONGO_URI);
  console.log(apply ? "APPLYING email key backfill" : "DRY RUN (no writes). Re-run with --apply to write.");
  const report = await run(mongoose.connection.db, { apply });
  for (const [coll, r] of Object.entries(report)) {
    console.log(`${coll}:`);
    for (const [k, v] of Object.entries(r)) if (k !== "samples") console.log(`  ${k}: ${v}`);
    if (r.samples.length) console.log(`  sample skipped (masked): ${r.samples.join(", ")}`);
  }
  await mongoose.disconnect();
}

module.exports = { plan, run };
if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
