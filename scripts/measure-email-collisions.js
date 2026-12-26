#!/usr/bin/env node
/**
 * READ-ONLY. Measures how email addresses would behave under the proposed canonical form
 * (docs/design/EMAIL_HARDENING.md). Kevin runs this; it only issues find() queries, never writes.
 *
 *   node scripts/measure-email-collisions.js
 *
 * Reads MONGO_URI from the environment (or .env). Prints counts only; any sample address is masked
 * (j***@g***.com) and never printed in full.
 */
const { canonicalEmail, legacyNormalize, maskEmail } = require("../src/utils/email");

const isGmail = (e) => /@(gmail|googlemail)\.com$/.test(e || "");

/** Pure analysis, unit-tested. tenants/agents: [{ email, tenantId? , status? }] */
function analyse(tenants, agents) {
  const out = {
    tenants: tenants.length, agents: agents.length,
    tenantsUnreachableByLogin: 0,   // stored email != what the login validator would look up
    agentsUnreachableByLogin: 0,
    tenantCanonicalCollisions: 0,   // groups of >1 tenant sharing a canonical key
    tenantsInCollisions: 0,
    tenantGmailNeedingChange: 0,    // stored value would change under canonical form
    tenantNonGmailNeedingChange: 0,
    legacyVsCanonicalDiffers: 0,    // validator today and canonical form disagree (non-Gmail strips)
    agentEmailAlsoTenant: 0,        // agent address equals some tenant's address (tenant wins at login)
    agentEmailInMultipleTenants: 0, // same address is an agent of >1 tenant (login/reset pick one at random)
    samples: [],
  };
  const byKey = new Map();
  for (const t of tenants) {
    const stored = t.email, key = canonicalEmail(stored), legacy = legacyNormalize(stored);
    if (legacy !== stored) out.tenantsUnreachableByLogin++;
    if (key !== stored) (isGmail(stored) ? out.tenantGmailNeedingChange++ : out.tenantNonGmailNeedingChange++);
    if (key !== legacy) out.legacyVsCanonicalDiffers++;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(stored);
  }
  for (const [, list] of byKey) if (list.length > 1) {
    out.tenantCanonicalCollisions++; out.tenantsInCollisions += list.length;
    if (out.samples.length < 5) out.samples.push(list.map(maskEmail).join("  ~  "));
  }
  const tenantKeys = new Set(byKey.keys());
  const agentTenants = new Map();
  for (const a of agents) {
    if (legacyNormalize(a.email) !== a.email) out.agentsUnreachableByLogin++;
    const k = canonicalEmail(a.email);
    if (a.role !== "owner" && tenantKeys.has(k)) out.agentEmailAlsoTenant++;
    if (!agentTenants.has(k)) agentTenants.set(k, new Set());
    agentTenants.get(k).add(String(a.tenantId));
  }
  for (const [, s] of agentTenants) if (s.size > 1) out.agentEmailInMultipleTenants++;
  return out;
}

async function main() {
  require("dotenv").config();
  const mongoose = require("mongoose");
  if (!process.env.MONGO_URI) { console.error("MONGO_URI is not set"); process.exit(2); }
  await mongoose.connect(process.env.MONGO_URI);
  const db = mongoose.connection;
  const tenants = await db.collection("tenants").find({}, { projection: { email: 1 } }).toArray();
  const agents = await db.collection("agents").find({}, { projection: { email: 1, tenantId: 1, role: 1 } }).toArray();
  const r = analyse(tenants, agents);
  console.log("Email collision measurement (read-only, addresses masked)");
  for (const [k, v] of Object.entries(r)) if (k !== "samples") console.log(`  ${k}: ${v}`);
  if (r.samples.length) { console.log("  sample collision groups:"); r.samples.forEach((s) => console.log(`    ${s}`)); }
  await mongoose.disconnect();
}

module.exports = { analyse };
if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
