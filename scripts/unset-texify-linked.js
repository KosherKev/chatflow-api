#!/usr/bin/env node
/**
 * One-off: remove the obsolete `texifyLinked` field from Tenant documents (the field was set only by
 * the removed Texify federation endpoint; the schema no longer has it, so it is inert but still stored).
 *
 *   node scripts/unset-texify-linked.js            # dry run: counts only
 *   node scripts/unset-texify-linked.js --apply    # does the $unset
 *
 * Reads MONGO_URI from the environment (or .env). Touches only Tenant.texifyLinked.
 */
require("dotenv").config();
const mongoose = require("mongoose");

const apply = process.argv.includes("--apply");

(async () => {
  if (!process.env.MONGO_URI) { console.error("MONGO_URI is not set"); process.exit(2); }
  await mongoose.connect(process.env.MONGO_URI);
  const tenants = mongoose.connection.collection("tenants");
  const filter = { texifyLinked: { $exists: true } };
  const total = await tenants.countDocuments(filter);
  const linked = await tenants.countDocuments({ texifyLinked: true });
  console.log(`${total} tenant(s) still have a texifyLinked field (${linked} set to true).`);
  if (!apply) console.log("Dry run: nothing changed. Re-run with --apply to remove the field.");
  else {
    const r = await tenants.updateMany(filter, { $unset: { texifyLinked: "" } });
    console.log(`Updated ${r.modifiedCount} tenant(s). Remaining: ${await tenants.countDocuments(filter)}.`);
  }
  await mongoose.disconnect();
})().catch((e) => { console.error(e.message); process.exit(1); });
