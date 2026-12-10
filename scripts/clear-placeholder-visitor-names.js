#!/usr/bin/env node
/**
 * One-off: clear visitor names that are exactly the placeholder "Visitor" so the inbox falls back to
 * email / phone / "Anonymous visitor <id>" and a later signed-in load can fill the real name in.
 *
 *   node scripts/clear-placeholder-visitor-names.js --tenant <tenantId>            # dry run: counts only
 *   node scripts/clear-placeholder-visitor-names.js --tenant <tenantId> --apply    # does the update
 *
 * Reads MONGO_URI from the environment (or .env). Only touches Visitor.metadata.name; nothing else.
 */
require("dotenv").config();
const mongoose = require("mongoose");
const Visitor = require("../src/models/Visitor");

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i > -1 ? process.argv[i + 1] : null; };
const apply = process.argv.includes("--apply");
const tenant = arg("tenant");

(async () => {
  if (!tenant || !mongoose.isValidObjectId(tenant)) { console.error("Usage: --tenant <tenantId> [--apply]"); process.exit(2); }
  if (!process.env.MONGO_URI) { console.error("MONGO_URI is not set"); process.exit(2); }
  await mongoose.connect(process.env.MONGO_URI);
  const filter = { tenantId: tenant, "metadata.name": { $regex: /^\s*visitor\s*$/i } };
  const matching = await Visitor.countDocuments(filter);
  console.log(`${matching} visitor(s) in tenant ${tenant} are named "Visitor".`);
  if (!apply) console.log("Dry run: nothing changed. Re-run with --apply to clear them.");
  else {
    const r = await Visitor.updateMany(filter, { $set: { "metadata.name": null } });
    const left = await Visitor.countDocuments(filter);
    console.log(`Cleared ${r.modifiedCount} row(s). Still named "Visitor": ${left}.`);
  }
  await mongoose.disconnect();
})().catch((e) => { console.error(e.message); process.exit(1); });
