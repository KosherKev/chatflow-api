#!/usr/bin/env node
/**
 * READ-ONLY status check for the Helply content sync. Writes nothing, calls no network service except the
 * database read connection (find / count / aggregate only). Never prints keys, page text or visitor data.
 *
 *   node scripts/helply-sync-status.js [--domain texify.org] [--json]
 *
 * Without --domain: every property with settings.helply.enabled true. With --domain: properties whose
 * domain or name matches (case-insensitive substring), whether or not Helply is on.
 * Reads MONGO_URI from the environment (or .env).
 */
const MAX_URLS = 40;

const verdict = (p) => {
  const h = p.helply || {};
  if (!h.enabled) return "Helply off";
  if (!h.hasKey) return "Helply on but no key stored";
  if (h.syncContent === false) return "content sync switched off for this property";
  if (h.syncStatus === "syncing") return "sync running now";
  if (h.syncStatus === "failed" || h.syncStatus === "key_rejected" || h.syncStatus === "unavailable") {
    return `sync failed: ${h.syncError || h.syncStatus}`;
  }
  if (h.syncStatus === "synced" && h.syncedAt) return `synced ${h.syncedItems || 0} items at ${new Date(h.syncedAt).toISOString()}`;
  const pages = p.pages?.count || 0;
  const hasSiteText = pages > 0;
  const ownWithText = p.owner?.withText || 0;
  if (!hasSiteText && !ownWithText) return "no page text yet: reindex needed";
  return "ready to sync";
};

const fmt = (v) => (v === null || v === undefined ? "-" : v instanceof Date ? v.toISOString() : String(v));
const yn = (b) => (b ? "yes" : "no");
const hostOf = (u) => { try { return new URL(u).host; } catch { return u ? "(unparseable)" : null; } };
const pathOf = (u) => { try { const x = new URL(u); return x.pathname + (x.search ? "?…" : ""); } catch { return "(unparseable)"; } };

const render = (p) => {
  const h = p.helply, s = p.site, L = [];
  L.push(`== ${p.name} (${p.domain}) ==`);
  L.push(`plan: ${fmt(p.plan)}`);
  L.push(`helply enabled: ${yn(h.enabled)}   hasKey: ${yn(h.hasKey)}   baseUrl host: ${fmt(h.baseUrl)}`);
  L.push(`syncContent: ${fmt(h.syncContent)}   syncStatus: ${fmt(h.syncStatus)}   syncedAt: ${fmt(h.syncedAt)}   syncedItems: ${fmt(h.syncedItems)}`);
  L.push(`syncError: ${fmt(h.syncError)}   syncNote: ${fmt(h.syncNote)}`);
  if (s) L.push(`site source: status ${fmt(s.status)}, lastIndexedAt ${fmt(s.lastIndexedAt)}, pagesIndexed ${fmt(s.pagesIndexed)}, chunkCount ${fmt(s.chunkCount)}, note ${fmt(s.note)}`);
  else L.push("site source: none");
  L.push(`KnowledgePage rows: ${p.pages.count}, total characters: ${p.pages.totalChars}`);
  p.pages.urls.forEach((u) => L.push(`  ${u.path}  (${u.textLength} chars)`));
  if (p.pages.count > p.pages.urls.length) L.push(`  … ${p.pages.count - p.pages.urls.length} more not listed`);
  L.push(`owner text/file sources: ${p.owner.total} (with syncText ${p.owner.withText}, without ${p.owner.withoutText})`);
  p.owner.titles.forEach((t) => L.push(`  [${t.type}] ${t.title}: ${t.hasText ? "has syncText" : "no syncText"}`));
  L.push(`VERDICT: ${p.verdict}`);
  return L.join("\n");
};

const collect = async (db, filter) => {
  const props = await db.collection("properties").aggregate([
    { $match: filter },
    { $project: {
      name: 1, domain: 1, tenantId: 1,
      enabled: { $eq: ["$settings.helply.enabled", true] },
      hasKey: { $gt: [{ $strLenCP: { $convert: { input: "$settings.helply.relayKeyEnc", to: "string", onError: "", onNull: "" } } }, 0] },
      baseUrl: "$settings.helply.baseUrl",
      syncContent: "$settings.helply.syncContent", syncStatus: "$settings.helply.syncStatus",
      syncedAt: "$settings.helply.syncedAt", syncedItems: "$settings.helply.syncedItems",
      syncError: "$settings.helply.syncError", syncNote: "$settings.helply.syncNote",
    } },
    { $sort: { name: 1 } },
  ]).toArray();
  const out = [];
  for (const p of props) {
    const tenant = await db.collection("tenants").findOne({ _id: p.tenantId }, { projection: { plan: 1 } });
    const site = await db.collection("knowledgesources").findOne({ propertyId: p._id, type: "site" },
      { projection: { status: 1, lastIndexedAt: 1, pagesIndexed: 1, chunkCount: 1, note: 1 } });
    const pageAgg = await db.collection("knowledgepages").aggregate([
      { $match: { propertyId: p._id } },
      { $project: { url: 1, len: { $strLenCP: { $ifNull: ["$text", ""] } } } },
      { $sort: { url: 1 } },
    ]).toArray();
    const owner = await db.collection("knowledgesources").aggregate([
      { $match: { propertyId: p._id, type: { $in: ["text", "file"] } } },
      { $project: { type: 1, title: 1, hasText: { $gt: [{ $strLenCP: { $convert: { input: "$syncText", to: "string", onError: "", onNull: "" } } }, 0] } } },
      { $sort: { title: 1 } },
    ]).toArray();
    const rec = {
      name: p.name, domain: p.domain, plan: tenant?.plan ?? null,
      helply: { enabled: p.enabled, hasKey: p.hasKey, baseUrl: hostOf(p.baseUrl), syncContent: p.syncContent ?? null,
        syncStatus: p.syncStatus ?? null, syncedAt: p.syncedAt ?? null, syncedItems: p.syncedItems ?? 0,
        syncError: p.syncError ?? null, syncNote: p.syncNote ?? null },
      site: site ? { status: site.status, lastIndexedAt: site.lastIndexedAt ?? null, pagesIndexed: site.pagesIndexed, chunkCount: site.chunkCount, note: site.note ?? null } : null,
      pages: { count: pageAgg.length, totalChars: pageAgg.reduce((n, x) => n + x.len, 0),
        urls: pageAgg.slice(0, MAX_URLS).map((x) => ({ path: pathOf(x.url), textLength: x.len })) },
      owner: { total: owner.length, withText: owner.filter((o) => o.hasText).length, withoutText: owner.filter((o) => !o.hasText).length,
        titles: owner.map((o) => ({ type: o.type, title: o.title, hasText: o.hasText })) },
    };
    rec.verdict = verdict(rec);
    out.push(rec);
  }
  return out;
};

const main = async () => {
  const argv = process.argv.slice(2);
  const json = argv.includes("--json");
  const di = argv.indexOf("--domain");
  const domain = di >= 0 ? argv[di + 1] : null;
  if (argv.includes("--help") || (di >= 0 && !domain)) { console.log("usage: node scripts/helply-sync-status.js [--domain texify.org] [--json]   (read-only)"); return; }
  require("dotenv").config();
  if (!process.env.MONGO_URI) { console.error("MONGO_URI is not set"); process.exit(2); }
  const mongoose = require("mongoose");
  await mongoose.connect(process.env.MONGO_URI, { readPreference: "secondaryPreferred" });
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const filter = domain
    ? { $or: [{ domain: { $regex: esc(domain), $options: "i" } }, { name: { $regex: esc(domain), $options: "i" } }] }
    : { "settings.helply.enabled": true };
  const recs = await collect(mongoose.connection.db, filter);
  if (json) console.log(JSON.stringify(recs, null, 2));
  else if (!recs.length) console.log("No matching properties.");
  else console.log(recs.map(render).join("\n\n"));
  await mongoose.disconnect();
};

module.exports = { verdict };
if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
