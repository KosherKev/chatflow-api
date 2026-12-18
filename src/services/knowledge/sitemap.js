/**
 * Sitemap discovery for the website indexer (AI plan A2). Sitemaps are the way
 * JavaScript single-page apps (whose HTML has no links) tell crawlers which pages
 * exist. Same rules as the rest of the crawler: every fetch goes through safeGet
 * (SSRF-guarded), same host only, robots.txt rules applied by the caller, and hard
 * caps on how many sitemap files and URLs we will read. Content is UNTRUSTED.
 * Compressed sitemaps (.xml.gz) are not supported: we send no Accept-Encoding.
 */
const cheerio = require("cheerio");
const { sameHost, SsrfError } = require("./safeFetch");

const SITEMAP_LIMITS = { maxSitemapFiles: 5, maxUrls: 500, maxIndexDepth: 2 };

/** `Sitemap:` lines in robots.txt (they apply to everyone, independent of user-agent groups). */
const parseRobotsSitemaps = (text) => {
  const out = [];
  for (const raw of String(text || "").split(/\r?\n/)) {
    const m = raw.replace(/#.*$/, "").trim().match(/^sitemap\s*:\s*(\S+)$/i);
    if (m) out.push(m[1]);
  }
  return out;
};

/** @returns {{ kind:"index"|"urlset"|"unknown", locs:string[] }} */
const parseSitemapXml = (xml) => {
  const $ = cheerio.load(String(xml), { xmlMode: true });
  const locs = (sel) => $(sel).map((_, el) => $(el).text().trim()).get().filter(Boolean);
  if ($("sitemapindex").length) return { kind: "index", locs: locs("sitemapindex > sitemap > loc") };
  if ($("urlset").length) return { kind: "urlset", locs: locs("urlset > url > loc") };
  return { kind: "unknown", locs: [] };
};

/**
 * Collect page URLs from sitemaps. Never throws for a bad/missing sitemap (the normal
 * link crawl still runs); SSRF-blocked sitemap URLs are simply skipped.
 * @param {(url:string)=>Promise<{status,body,headers,url}>} get  safeGet bound to the crawl's options
 * @param {URL} base  final home page URL (defines "same host")
 * @param {string[]} robotsSitemaps  `Sitemap:` URLs from robots.txt
 * @returns {{ urls:string[], files:string[], truncated:boolean }}
 */
const discoverSitemapUrls = async (get, base, robotsSitemaps = [], limits = {}) => {
  const L = { ...SITEMAP_LIMITS, ...limits };
  const pending = [];
  const queued = new Set();
  const add = (href, depth) => {
    let u; try { u = new URL(href, base); } catch { return; }
    if (!/^https?:$/.test(u.protocol) || !sameHost(base, u)) return;
    u.hash = "";
    if (queued.has(u.href)) return;
    queued.add(u.href);
    pending.push({ url: u.href, depth });
  };
  for (const s of robotsSitemaps) add(s, 0);
  add("/sitemap.xml", 0);

  const urls = [], files = [], seenUrls = new Set();
  let truncated = false, fetched = 0;
  while (pending.length) {
    if (fetched >= L.maxSitemapFiles) { truncated = true; break; }
    const { url, depth } = pending.shift();
    fetched++;
    let res;
    try { res = await get(url); }
    catch (err) { if (err instanceof SsrfError) continue; continue; }
    if (res.status !== 200) continue;
    const parsed = parseSitemapXml(res.body.toString("utf8"));
    if (parsed.kind === "unknown") continue;
    files.push(url);
    if (res.truncated) truncated = true;
    if (parsed.kind === "index") {
      if (depth < L.maxIndexDepth) parsed.locs.forEach((l) => add(l, depth + 1));
      continue;
    }
    for (const loc of parsed.locs) {
      if (urls.length >= L.maxUrls) { truncated = true; break; }
      let u; try { u = new URL(loc, base); } catch { continue; }
      if (!/^https?:$/.test(u.protocol) || !sameHost(base, u)) continue;
      u.hash = "";
      if (seenUrls.has(u.href)) continue;
      seenUrls.add(u.href);
      urls.push(u.href);
    }
  }
  return { urls, files, truncated };
};

module.exports = { parseRobotsSitemaps, parseSitemapXml, discoverSitemapUrls, SITEMAP_LIMITS };
