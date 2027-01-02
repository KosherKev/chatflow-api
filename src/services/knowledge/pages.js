/** Page ids and page records for the Helply content sync. */
const crypto = require("crypto");

const MAX_PAGES = 30;
const MAX_PAGE_CHARS = 20000;
const TRACKING = /^(utm_.*|fbclid|gclid)$/i;

/** Lower-case host, no fragment, no trailing slash, query kept with keys sorted minus tracking keys. */
const normalizeUrl = (raw) => {
  const u = new URL(String(raw));
  u.hash = "";
  const entries = [...u.searchParams.entries()].filter(([k]) => !TRACKING.test(k));
  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
  const qs = new URLSearchParams(entries).toString();
  return `${u.origin}${u.pathname.replace(/\/+$/, "")}${qs ? `?${qs}` : ""}`;
};

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const pageId = (url) => `pg_${sha256(normalizeUrl(url)).slice(0, 24)}`;

/** Crawl result pages -> KnowledgePage rows (deduplicated by id, at most 30, text cut at 20,000). */
const buildPageDocs = (pages, { propertyId, sourceId, batch }) => {
  const seen = new Set();
  const out = [];
  for (const p of pages) {
    if (out.length >= MAX_PAGES) break;
    let id;
    try { id = pageId(p.url); } catch { continue; }
    if (seen.has(id)) continue;
    seen.add(id);
    const text = String(p.text || "").slice(0, MAX_PAGE_CHARS);
    const title = String(p.title || "").slice(0, 200);
    out.push({ propertyId, sourceId, pageId: id, url: p.url, title, text, hash: sha256(`${title}\n${p.url}\n${text}`), batch });
  }
  return out;
};

module.exports = { normalizeUrl, pageId, buildPageDocs, MAX_PAGES, MAX_PAGE_CHARS };
