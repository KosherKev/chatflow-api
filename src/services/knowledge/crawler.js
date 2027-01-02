/**
 * Same-site crawler + HTML → text extraction (AI plan A2). All network access
 * goes through safeFetch. Everything fetched is UNTRUSTED text (it may contain
 * prompt-injection attempts); it is treated as data downstream.
 */
const cheerio = require("cheerio");
const { safeGet, sameHost, SsrfError, FetchError, DEFAULTS } = require("./safeFetch");
const { stripInjection } = require("../aiReplyGuard");
const { parseRobotsSitemaps, discoverSitemapUrls } = require("./sitemap");
const { parseRobots, robotsAllows } = require("./robots");

// maxCharsPerPage keeps one huge page from consuming a property's whole chunk budget (~20 kB ≈ 10 chunks).
const LIMITS = { maxPages: 30, maxDepth: 2, totalMs: 30000, hardCeilingExtraMs: 90000, maxBytes: DEFAULTS.maxBytes, minTextChars: 40, maxCharsPerPage: 20000 };
const SKIP_EXT = /\.(pdf|jpe?g|png|gif|webp|svg|ico|bmp|zip|gz|tar|rar|7z|mp3|mp4|mov|avi|wav|css|js|json|xml|doc|docx|xls|xlsx|ppt|pptx|exe|dmg|apk)$/i;

// ─── extraction ──────────────────────────────────────────────────────────────

const collapse = (s) => s.replace(/[ \t\f\v ]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();

/** @returns {{ title:string, text:string, bodyTextLength:number, links:string[] }}  bodyTextLength excludes the meta description prepended to text. */
const extractPage = (html, pageUrl) => {
  const $ = cheerio.load(html);
  const title = collapse($("title").first().text()) || collapse($("h1").first().text());
  const description = collapse($('meta[name="description"]').attr("content") || "");

  // Links first (before we strip nav/footer, which are often where the site map lives).
  const links = [];
  $("a[href]").each((_, a) => {
    const href = ($(a).attr("href") || "").trim();
    if (!href || /^(mailto|tel|javascript|sms|data):/i.test(href) || href.startsWith("#")) return;
    try { const u = new URL(href, pageUrl); u.hash = ""; links.push(u.href); } catch { /* ignore */ }
  });

  $("script, style, noscript, svg, iframe, template, nav, footer, aside, form, [hidden], [aria-hidden='true']").remove();
  const root = $("main").length ? $("main").first() : $("article").length ? $("article").first() : $("body");
  root.find("h1,h2,h3,h4,h5,h6").each((_, el) => { const t = collapse($(el).text()); $(el).replaceWith(t ? `\n\n# ${t}\n\n` : ""); });
  root.find("br").replaceWith("\n");
  root.find("p, li, div, section, tr, dt, dd, blockquote, pre").each((_, el) => { $(el).append("\n"); });
  root.find("li").each((_, el) => { $(el).prepend("- "); });
  root.find("td, th").each((_, el) => { $(el).append(" "); });
  let text = collapse(root.text());
  const bodyTextLength = text.length;
  if (description && !text.includes(description)) text = `${description}\n\n${text}`;
  return { title, text, bodyTextLength, links };
};

// ─── crawl ───────────────────────────────────────────────────────────────────

const normalizeStart = (domain) => {
  const d = String(domain || "").trim();
  if (!d) throw new FetchError("Set your website's domain in the property settings first.", "NO_DOMAIN");
  return /^https?:\/\//i.test(d) ? d : `https://${d}`;
};

/** Links that the crawl loop would follow from a page (same site, a page-like URL, no query string). */
const followableLinks = (links, base) => links.filter((link) => {
  let u; try { u = new URL(link); } catch { return false; }
  return /^https?:$/.test(u.protocol) && sameHost(base, u) && !SKIP_EXT.test(u.pathname) && !u.search;
});

const isHtml = (headers) => /text\/html|application\/xhtml\+xml/i.test(String(headers["content-type"] || ""));
const decode = (buf, headers) => {
  const cs = (String(headers["content-type"] || "").match(/charset=([^;]+)/i) || [])[1];
  try { return new TextDecoder(cs ? cs.trim().toLowerCase() : "utf-8").decode(buf); } catch { return new TextDecoder("utf-8").decode(buf); }
};

/**
 * @param {string} domain  the property's website (bare domain or URL)
 * @param {object} fetchOptions  passed to safeGet (tests only: allowIps, allowAnyPort, dnsLookup)
 * @param {object|null} renderer  optional JS render worker client (renderClient.createRenderer). Used ONLY for pages whose
 *   static HTML has almost no text; pages with content are never rendered. Any render failure falls back to the static result.
 * @returns {{ pages:{url,title,text}[], skipped:{url,reason}[], truncated:boolean, startUrl:string }}
 */
const crawlSite = async (domain, { fetchOptions = {}, limits = {}, renderer = null, clock = Date.now } = {}) => {
  const L = { ...LIMITS, ...limits };
  const started = clock();
  // The render worker's wake-up (free tier cold start) is excluded from the crawl budget: it is waiting, not crawling.
  // The reserve and budget checks use elapsed() (wall time minus waking); the hard ceiling uses wall time, so nothing runs unbounded.
  let excludedMs = 0;
  const elapsed = () => clock() - started - excludedMs;
  const hardCeilingMs = L.totalMs + L.hardCeilingExtraMs;
  const get = (u) => safeGet(u, { ...fetchOptions, maxBytes: L.maxBytes });

  // Start URL: try https, then http if the site isn't reachable over https.
  let startUrl = normalizeStart(domain);
  let first;
  try { first = await get(startUrl); }
  catch (err) {
    if (err instanceof SsrfError || !/^https:/i.test(startUrl) || err.code === "NO_DOMAIN") throw err;
    startUrl = startUrl.replace(/^https:/i, "http:");
    first = await get(startUrl);
  }
  const base = new URL(first.url);

  // robots.txt — fail closed on server errors/timeouts, open on 404.
  let rules = [], robotsSitemaps = [];
  try {
    const rr = await get(new URL("/robots.txt", base).href);
    if (rr.status >= 500) throw new FetchError("robots.txt is unavailable", "ROBOTS_UNAVAILABLE");
    if (rr.status === 200) { const t = decode(rr.body, rr.headers); rules = parseRobots(t); robotsSitemaps = parseRobotsSitemaps(t); }
  } catch (err) {
    if (err instanceof SsrfError) throw err;
    throw new FetchError("Couldn't read the site's robots.txt, so it wasn't indexed (to be safe).", "ROBOTS_UNAVAILABLE");
  }
  if (!robotsAllows(rules, base.pathname + base.search)) throw new FetchError("The site's robots.txt asks crawlers not to index this page.", "ROBOTS_DISALLOWED");

  const pages = [], skipped = [], seen = new Set(), seenText = new Set();
  let truncated = false, renderedPages = 0;
  const shellRendered = [];
  const queue = [{ url: base.href, depth: 0, res: first }];
  seen.add(base.href);

  // Sitemap URLs (same host) are queued right after the home page, ahead of its links, so JS-only sites
  // whose HTML has no links still get indexed. They count against the same page/time limits and robots rules.
  // depth = maxDepth: a sitemap already lists the pages, so we don't also expand their links.
  const sm = await discoverSitemapUrls(get, base, robotsSitemaps);
  if (sm.truncated) truncated = true;
  let sitemapQueued = 0;
  for (const href of sm.urls) {
    const u = new URL(href);
    if (SKIP_EXT.test(u.pathname) || u.search || seen.has(u.href)) continue;
    if (!robotsAllows(rules, u.pathname)) { skipped.push({ url: u.href, reason: "disallowed by robots.txt" }); continue; }
    seen.add(u.href);
    queue.push({ url: u.href, depth: L.maxDepth });
    sitemapQueued++;
  }

  while (queue.length) {
    if (pages.length >= L.maxPages) { truncated = true; break; }
    if (clock() - started > hardCeilingMs) { truncated = true; console.warn(`[indexer] hard time ceiling reached (${hardCeilingMs} ms wall), stopping crawl`); break; }
    if (elapsed() > L.totalMs) { truncated = true; break; }
    const { url, depth, res: preloaded } = queue.shift();
    try {
      const res = preloaded || (await get(url));
      if (res.status !== 200) { skipped.push({ url, reason: `status ${res.status}` }); continue; }
      if (!isHtml(res.headers)) { skipped.push({ url, reason: "not a web page" }); continue; }
      let extracted = extractPage(decode(res.body, res.headers), res.url);
      let renderNote = "";
      // Decide on the BODY text: a meta description alone must not make a JavaScript-only shell look like it has content.
      const minText = renderer ? renderer.minTextChars : 0;
      const shellMax = renderer ? (renderer.shellMaxTextChars ?? 300) : 0;
      const noBody = extracted.bodyTextLength < minText;
      const linklessShell = !noBody && extracted.bodyTextLength < shellMax && followableLinks(extracted.links, base).length === 0;
      if (renderer && (noBody || linklessShell)) {
        if (elapsed() > L.totalMs - 15000) renderNote = " (out of time to render it)";
        else if (!renderer.canRender()) renderNote = renderer.lastError ? ` (render unavailable: ${renderer.lastError})` : " (render limit reached)";
        else {
          try {
            // First page that really needs rendering: wake the worker now (never for server-rendered sites), off the budget clock.
            if (typeof renderer.wake === "function" && !(renderer.isWarm && renderer.isWarm())) {
              const w0 = clock();
              try { await renderer.wake(); }
              finally {
                const waited = clock() - w0;
                excludedMs += waited;
                console.log(`[indexer] render worker wake ms=${waited} excluded from budget`);
              }
            }
            const rr = await renderer.render(res.url);
            const finalUrl = new URL(rr.finalUrl);
            if (!sameHost(base, finalUrl)) throw new FetchError("The rendered page left the site", "CROSS_HOST_REDIRECT");
            extracted = extractPage(rr.html, finalUrl.href);
            renderedPages++;
            if (linklessShell) shellRendered.push(new URL(res.url).pathname);
          } catch (err) { renderNote = ` (needs JavaScript; render failed: ${err.message})`; }
        }
      }
      const { title, links } = extracted;
      let text = stripInjection(extracted.text); // third-party page text: drop lines that read as instructions to an AI
      if (text.length > L.maxCharsPerPage) { text = text.slice(0, text.lastIndexOf(" ", L.maxCharsPerPage) > 0 ? text.lastIndexOf(" ", L.maxCharsPerPage) : L.maxCharsPerPage); truncated = true; }
      // Dedupe on whitespace-normalised text: the same page reached by two URLs rarely matches byte for byte.
      const key = text.replace(/\s+/g, " ").toLowerCase();
      if (text.length >= L.minTextChars && !seenText.has(key)) { seenText.add(key); pages.push({ url: res.url, title, text }); }
      else skipped.push({ url, reason: text.length < L.minTextChars ? `no readable text${renderNote}` : "duplicate content" });
      if (depth >= L.maxDepth) continue;
      for (const link of links) {
        let u; try { u = new URL(link); } catch { continue; }
        if (!/^https?:$/.test(u.protocol) || !sameHost(base, u) || SKIP_EXT.test(u.pathname)) continue;
        if (u.search) continue; // query strings: calendars, filters, session ids — endless variants
        if (!robotsAllows(rules, u.pathname)) { skipped.push({ url: u.href, reason: "disallowed by robots.txt" }); continue; }
        if (seen.has(u.href)) continue;
        seen.add(u.href);
        queue.push({ url: u.href, depth: depth + 1 });
      }
    } catch (err) {
      if (err instanceof SsrfError) { skipped.push({ url, reason: "blocked address" }); continue; }
      skipped.push({ url, reason: err.message });
    }
  }
  if (queue.length) truncated = true;
  if (shellRendered.length) console.log(`[indexer] rendered ${shellRendered.length} page(s) as JavaScript shells (short text, no links): ${shellRendered.slice(0, 10).join(" ")}`);
  if (!pages.length) throw new FetchError("No readable text was found on the site.", "NO_CONTENT");
  return { pages, skipped, truncated, startUrl, sitemap: { files: sm.files, urls: sitemapQueued }, rendered: renderedPages };
};

module.exports = { crawlSite, extractPage, parseRobots, robotsAllows, normalizeStart, LIMITS };
