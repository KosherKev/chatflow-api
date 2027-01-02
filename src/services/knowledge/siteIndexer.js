/**
 * Website knowledge source (AI plan A2): crawl -> chunk -> swap.
 * The re-index button starts a background job; the old index stays live until
 * a new one is fully built, so a failed crawl never leaves the AI with nothing.
 */
const KnowledgeSource = require("../../models/KnowledgeSource");
const KnowledgeChunk = require("../../models/KnowledgeChunk");
const KnowledgePage = require("../../models/KnowledgePage");
const { buildPageDocs } = require("./pages");
const contentSync = require("../helplyContentSync.service");
const { crawlSite, normalizeStart } = require("./crawler");
const { SsrfError, FetchError } = require("./safeFetch");
const { chunkText } = require("./chunker");
const { tokenize } = require("./tokenize");
const { KnowledgeError, LIMITS } = require("./ingest");
const { createRenderer, renderConfig } = require("./renderClient");

const STALE_MS = 5 * 60 * 1000;   // a run older than this is presumed dead
const MIN_INTERVAL_MS = 2 * 60 * 1000;
const MAX_PER_DAY = 3;

/**
 * JS rendering is opt-in per deployment (RENDER_WORKER_ENABLED + URL + secret) and only reachable through the
 * Pro-gated reindex route. A tenant's daily rendered-page allowance is shared across their properties.
 * Returns null when rendering is off or the tenant has used today's allowance. (Concurrent crawls can overshoot
 * the cap by at most one crawl's per-crawl limit; usage is recorded when each crawl ends.)
 */
const buildRenderer = async (property, env = process.env) => {
  const cfg = renderConfig(env);
  if (!cfg.enabled) return null;
  const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const rows = await KnowledgeSource.find({ tenantId: property.tenantId, "renderUsage.at": { $gt: dayAgo } }).select("renderUsage").lean();
  const used = rows.reduce((n, r) => n + r.renderUsage.filter((u) => u.at > dayAgo).reduce((m, u) => m + u.pages, 0), 0);
  const remaining = cfg.dailyPagesPerTenant - used;
  if (remaining <= 0) return null;
  return createRenderer({ url: cfg.url, secret: cfg.secret, maxPages: Math.min(cfg.maxPagesPerCrawl, remaining), minTextChars: cfg.minTextChars, shellMaxTextChars: cfg.shellMaxTextChars, wakeTimeoutMs: cfg.wakeTimeoutMs, pageTimeoutMs: cfg.pageTimeoutMs });
};

const userMessage = (err) => {
  if (err instanceof SsrfError) return "That address can't be indexed: it isn't a public website.";
  if (err instanceof FetchError) return err.message;
  console.error("site index failed:", err);
  return "Something went wrong while indexing the site. Please try again later.";
};

/**
 * Validate, claim and launch a re-index. Returns { source, done } where `done`
 * resolves when the background job finishes (callers may ignore it; tests await it).
 */
const startReindex = async ({ property, fetchOptions = {}, limits = {}, renderer }) => {
  const startUrl = normalizeStart(property.domain); // throws NO_DOMAIN
  let host;
  try { host = new URL(startUrl).hostname; } catch { throw new KnowledgeError(400, "BAD_DOMAIN", "The website domain on this property isn't valid."); }

  const now = new Date();
  const existing = await KnowledgeSource.findOne({ propertyId: property._id, type: "site" });
  if (existing) {
    if (existing.status === "indexing" && existing.indexStartedAt && now - existing.indexStartedAt < STALE_MS) {
      throw new KnowledgeError(409, "ALREADY_INDEXING", "Your website is already being indexed. Check back in a minute.");
    }
    const dayAgo = now.getTime() - 24 * 60 * 60 * 1000;
    const recent = existing.reindexAttempts.filter((d) => d.getTime() > dayAgo);
    const last = recent.length ? Math.max(...recent.map((d) => d.getTime())) : 0;
    if (recent.length >= MAX_PER_DAY) throw new KnowledgeError(429, "RATE_LIMITED", `You can re-index your website up to ${MAX_PER_DAY} times a day.`);
    if (now.getTime() - last < MIN_INTERVAL_MS) throw new KnowledgeError(429, "RATE_LIMITED", "Please wait a couple of minutes before re-indexing again.");
  }

  // Atomic claim: only one caller flips the source to "indexing".
  let source;
  if (existing) {
    source = await KnowledgeSource.findOneAndUpdate(
      { _id: existing._id, $or: [{ status: { $ne: "indexing" } }, { indexStartedAt: { $lt: new Date(now.getTime() - STALE_MS) } }] },
      { $set: { status: "indexing", indexStartedAt: now, error: null, title: `Website: ${host}` },
        $push: { reindexAttempts: { $each: [now], $slice: -10 } } },
      { returnDocument: "after" }
    );
    if (!source) throw new KnowledgeError(409, "ALREADY_INDEXING", "Your website is already being indexed. Check back in a minute.");
  } else {
    try {
      source = await KnowledgeSource.create({
        propertyId: property._id, tenantId: property.tenantId, type: "site", title: `Website: ${host}`,
        status: "indexing", indexStartedAt: now, reindexAttempts: [now],
      });
    } catch (err) {
      if (err.code === 11000) throw new KnowledgeError(409, "ALREADY_INDEXING", "Your website is already being indexed. Check back in a minute.");
      throw err;
    }
  }

  const done = runIndex({ source, property, fetchOptions, limits, renderer }).catch((err) => console.error("site index job crashed:", err));
  return { source, done };
};

const runIndex = async ({ source, property, fetchOptions, limits, renderer }) => {
  try {
    if (renderer === undefined) renderer = await buildRenderer(property).catch((err) => { console.error("render setup failed:", err.message); return null; });
    // A rendered crawl is slow (free worker: ~0.1 CPU), so it gets the longer budget; plain crawls keep theirs.
    const crawlLimits = renderer ? { totalMs: renderConfig().crawlBudgetMs, ...limits } : limits;
    let result;
    try { result = await crawlSite(property.domain, { fetchOptions, limits: crawlLimits, renderer }); }
    finally {
      if (renderer?.stats.attempted) await KnowledgeSource.updateOne({ _id: source._id }, { $push: { renderUsage: { $each: [{ at: new Date(), pages: renderer.stats.attempted }], $slice: -20 } } }).catch(() => {});
    }
    if (!(await KnowledgeSource.exists({ _id: source._id }))) return; // deleted while crawling
    // Skipped-page reasons are otherwise discarded; keep the render-related ones in the logs so "why wasn't page X rendered?" is answerable.
    const renderSkips = result.skipped.filter((x) => /render|JavaScript/i.test(x.reason));
    if (renderSkips.length) console.log(`site index: ${renderSkips.length} page(s) not rendered: ${renderSkips.slice(0, 5).map((x) => `${new URL(x.url).pathname}${x.reason}`).join("; ")}`);

    const others = await KnowledgeChunk.countDocuments({ propertyId: property._id, sourceId: { $ne: source._id } });
    const room = Math.max(0, LIMITS.maxChunks - others);
    const batch = String(new (require("mongoose").Types.ObjectId)());
    const docs = [];
    let pagesUsed = 0, chars = 0, cut = result.truncated;
    for (const page of result.pages) {
      const chunks = chunkText(page.text).map((c) => `Source page: ${page.url}\n${c}`);
      if (docs.length + chunks.length > room) { cut = true; if (!docs.length && room > 0) chunks.length = Math.min(chunks.length, room); else break; }
      chunks.forEach((c) => docs.push({
        propertyId: property._id, sourceId: source._id, sourceTitle: (page.title || page.url).slice(0, 200), ord: docs.length,
        text: c, tokens: tokenize(`${page.title} ${c}`), batch,
      }));
      pagesUsed += 1; chars += page.text.length;
      if (docs.length >= room) { cut = pagesUsed < result.pages.length || cut; break; }
    }
    if (!docs.length) throw new FetchError("There's no room left in this property's knowledge base. Remove something first.", "NO_ROOM");

    await KnowledgeChunk.insertMany(docs);
    // Full page text for the Helply content sync: same generation (`batch`), written before anything old is removed.
    // A failure here must never fail the index: the old pages simply stay.
    let pagesWritten = false;
    try { await KnowledgePage.insertMany(buildPageDocs(result.pages, { propertyId: property._id, sourceId: source._id, batch })); pagesWritten = true; }
    catch (err) { console.error("page text save failed:", err.message); await KnowledgePage.deleteMany({ sourceId: source._id, batch }).catch(() => {}); }
    // Deleted mid-insert? Clean up what we just wrote and stop.
    if (!(await KnowledgeSource.exists({ _id: source._id }))) { await KnowledgeChunk.deleteMany({ sourceId: source._id }); await KnowledgePage.deleteMany({ sourceId: source._id }); return; }
    await KnowledgeChunk.deleteMany({ sourceId: source._id, batch: { $ne: batch } }); // swap: old generation goes
    if (pagesWritten) await KnowledgePage.deleteMany({ sourceId: source._id, batch: { $ne: batch } }).catch((err) => console.error("old page cleanup failed:", err.message));
    await KnowledgeSource.updateOne({ _id: source._id }, { $set: {
      status: "ready", error: null, lastIndexedAt: new Date(), pagesIndexed: pagesUsed, chunkCount: docs.length, charCount: chars,
      note: (cut ? `Indexed ${pagesUsed} page${pagesUsed === 1 ? "" : "s"}; stopped at a size or page limit.` : `Indexed ${pagesUsed} page${pagesUsed === 1 ? "" : "s"}.`)
        + (result.rendered ? ` ${result.rendered} needed JavaScript to display.` : ""),
    } });
    // Fire and forget: never delays or fails the index (no-op unless HELPLY_CONTENT_SYNC_ENABLED=true).
    try { if (pagesWritten) contentSync.trigger(property._id, "pages"); } catch (err) { console.warn("helply sync trigger failed:", err.message); }
  } catch (err) {
    const message = userMessage(err);
    const hasOld = await KnowledgeChunk.exists({ sourceId: source._id });
    await KnowledgeSource.updateOne({ _id: source._id }, { $set: { status: hasOld ? "ready" : "failed", error: message } });
  }
};

module.exports = { startReindex, runIndex, buildRenderer, STALE_MS, MAX_PER_DAY };
