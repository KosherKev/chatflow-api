/**
 * Sends a property's indexed site pages and owner-added texts/files to its Helply workspace
 * (helply docs/CHATFLOW_CONTENT_SYNC_DESIGN.md). Off unless HELPLY_CONTENT_SYNC_ENABLED=true AND the
 * property uses Helply with settings.helply.syncContent not switched off. Nothing here ever throws into
 * indexing, chat or property updates: triggers are fire and forget and record their outcome on the property.
 */
const Property = require("../models/Property");
const KnowledgePage = require("../models/KnowledgePage");
const KnowledgeSource = require("../models/KnowledgeSource");
const helply = require("./helply.service");

const KINDS = {
  page: { cap: 20000, prefix: "pg_", fallback: { sources: 30, charactersPerSource: 20000, charactersTotal: 600000 } },
  document: { cap: 100000, prefix: "src_", fallback: { sources: 20, charactersPerSource: 100000, charactersTotal: 400000 } },
};
const MIN_TEXT = 20;
const RETRY_DELAYS = [5000, 30000, 120000];           // then give up until the next trigger
const PURGE_DELAYS = [5000, 30000, 120000, 600000, 1800000];
const JOB_BUDGET_MS = 8 * 60 * 1000;
const STALE_MS = 15 * 60 * 1000;
const CONCURRENCY = 2;

const _internals = { sleep: (ms) => new Promise((r) => { const t = setTimeout(r, ms); t.unref?.(); }), now: () => Date.now() };

const flagOn = () => process.env.HELPLY_CONTENT_SYNC_ENABLED === "true";
const wantsSync = (property) => { const h = property?.settings?.helply; return !!(h?.enabled && h.syncContent !== false); };

// ── HTTP with retries ────────────────────────────────────────────────────────
const call = async (link, method, path, body, timeoutMs, ctx) => {
  for (let attempt = 0; ; attempt++) {
    const r = await helply.call(link, method, path, body, timeoutMs);
    if (!(r.status === 0 || r.status === 429 || r.status >= 500)) return r;
    if (attempt >= ctx.delays.length || _internals.now() > ctx.deadline) return { ...r, gaveUp: true };
    let wait = ctx.delays[attempt];
    if (r.status === 429 && r.retryAfterMs) wait = Math.min(Math.max(wait, r.retryAfterMs), 120000);
    await _internals.sleep(wait);
  }
};

/** Map a failed response to a property state. Messages are short and never contain keys. */
const classify = (r) => {
  const text = typeof r.data?.error?.message === "string" ? r.data.error.message.slice(0, 200) : null;
  if (r.status === 401) return { state: "key_rejected", error: "Helply rejected the relay key. Enter a valid key, then sync again." };
  if (r.status === 404) return { state: "unavailable", error: "Content sync is not available on this Helply workspace." };
  if (r.status === 409) return { state: "failed", error: `Helply limit reached: ${text || r.code || "source or storage limit"}` };
  if (r.status === 403) return { state: "failed", error: "Helply refused the update (read-only workspace)." };
  if (r.status === 413) return { state: "failed", error: "An item was too large for Helply." };
  if (r.gaveUp) return { state: "failed", error: "Helply could not be reached. It will be tried again on the next sync." };
  return { state: "failed", error: `Helply refused an item (${r.status}${r.code ? ` ${r.code}` : ""}).` };
};

const oneLine = (s, n) => String(s || "").replace(/\s+/g, " ").trim().slice(0, n);

// ── content ──────────────────────────────────────────────────────────────────
const loadItems = async (propertyId, kind) => {
  if (kind === "page") {
    const rows = await KnowledgePage.find({ propertyId }).sort({ createdAt: 1, _id: 1 }).lean();
    return { items: rows.map((p) => ({ id: p.pageId, body: { kind: "page", title: oneLine(p.title || p.url, 120), url: p.url, text: p.text } })), legacy: 0 };
  }
  const rows = await KnowledgeSource.find({ propertyId, type: { $in: ["text", "file"] } }).select("+syncText title").sort({ createdAt: 1, _id: 1 }).lean();
  // Sources added before this feature have no stored text; they sync once they are added again.
  return {
    items: rows.filter((r) => r.syncText).map((r) => ({ id: `src_${r._id}`, body: { kind: "document", title: oneLine(r.title, 120), text: r.syncText } })),
    legacy: rows.filter((r) => !r.syncText).length,
  };
};

const parseLimits = (limits, kind) => {
  const fb = KINDS[kind].fallback;
  const l = limits?.[kind] || {};
  const n = (v, d) => (Number.isFinite(v) && v > 0 ? v : d);
  return { sources: n(l.sources, fb.sources), charactersPerSource: n(l.charactersPerSource, fb.charactersPerSource), charactersTotal: n(l.charactersTotal, fb.charactersTotal) };
};

/** Cut, drop short texts and stay inside Helply's stated limits. */
const prepare = (items, kind, lim) => {
  const cap = Math.min(KINDS[kind].cap, lim.charactersPerSource);
  const out = []; let total = 0, dropped = 0;
  for (const it of items) {
    const text = it.body.text.slice(0, cap);
    if (text.trim().length < MIN_TEXT) continue;
    if (out.length >= lim.sources || total + text.length > lim.charactersTotal) { dropped++; continue; }
    total += text.length;
    out.push({ id: it.id, body: { ...it.body, text } });
  }
  return { items: out, dropped };
};

// ── one kind ─────────────────────────────────────────────────────────────────
const syncKind = async (link, property, kind, limits, ctx) => {
  const { items: all, legacy } = await loadItems(property._id, kind);
  const { items, dropped } = prepare(all, kind, parseLimits(limits, kind));
  const held = kind === "page" ? property.settings.helply.syncPages : property.settings.helply.syncDocs;
  const notes = [];
  if (legacy) notes.push(`${legacy} older item${legacy === 1 ? "" : "s"} must be added again to sync`);
  if (dropped) notes.push(`${dropped} ${kind === "page" ? "page" : "item"}${dropped === 1 ? "" : "s"} skipped (Helply limit)`);

  if (!items.length) {
    // Nothing of this kind left. Never send an empty keep list: clear the kind, and only if we ever sent it.
    if (held > 0) {
      const r = await call(link, "DELETE", `/v1/relay/knowledge/sources?kind=${kind}`, null, 30000, ctx);
      if (!r.ok) return { fail: classify(r) };
    }
    return { count: 0, notes };
  }

  let next = 0, fail = null;
  const worker = async () => {
    while (!fail) {
      const i = next++;
      if (i >= items.length) return;
      const it = items[i];
      const r = await call(link, "PUT", `/v1/relay/knowledge/sources/${it.id}`, it.body, 30000, ctx);
      if (!r.ok && !fail) fail = classify(r);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, worker));
  if (fail) return { fail };   // sync-complete only after every PUT of this kind succeeded

  const done = await call(link, "POST", "/v1/relay/knowledge/sync-complete", { kind, keep: items.map((i) => i.id) }, 30000, ctx);
  if (!done.ok) return { fail: classify(done) };
  return { count: items.length, notes };
};

// ── one sync run ─────────────────────────────────────────────────────────────
const setState = (propertyId, fields) =>
  Property.updateOne({ _id: propertyId }, { $set: Object.fromEntries(Object.entries(fields).map(([k, v]) => [`settings.helply.${k}`, v])) });

const runOnce = async (propertyId, scope) => {
  const property = await Property.findById(propertyId).select("+settings.helply.relayKeyEnc");
  const link = helply.linkFor(property);
  if (!link || !flagOn() || !wantsSync(property)) return setState(propertyId, { syncStatus: "idle", syncStartedAt: null });

  const ctx = { delays: RETRY_DELAYS, deadline: _internals.now() + JOB_BUDGET_MS };
  const g = await call(link, "GET", "/v1/relay/knowledge/sources", null, 15000, ctx);
  if (!g.ok) { const f = classify(g); return setState(propertyId, { syncStatus: f.state, syncError: f.error, syncStartedAt: null }); }
  if (g.data?.writable === false) {
    return setState(propertyId, { syncStatus: "unavailable", syncError: "Content sync is switched off on this Helply workspace.", syncStartedAt: null });
  }

  const kinds = scope === "pages" ? ["page"] : scope === "documents" ? ["document"] : ["page", "document"];
  const counts = { page: property.settings.helply.syncPages || 0, document: property.settings.helply.syncDocs || 0 };
  const notes = [];
  for (const kind of kinds) {
    const r = await syncKind(link, property, kind, g.data?.limits, ctx);
    if (r.fail) {
      await setState(propertyId, { syncStatus: r.fail.state, syncError: r.fail.error, syncStartedAt: null, syncPages: counts.page, syncDocs: counts.document });
      return;
    }
    counts[kind] = r.count; notes.push(...r.notes);
  }
  await setState(propertyId, {
    syncStatus: "synced", syncedAt: new Date(), syncedItems: counts.page + counts.document, syncError: null,
    syncNote: notes.length ? notes.join("; ").slice(0, 300) : null, syncStartedAt: null, syncPages: counts.page, syncDocs: counts.document,
  });
};

/**
 * Claim and run a sync. Returns { claimed, reason?, done } — `done` resolves when the run (and any
 * trigger that arrived meanwhile) has finished; callers may ignore it.
 * `manual` ("Sync now") also retries a property marked unavailable / key_rejected.
 */
const start = async (propertyId, { scope = "all", manual = false } = {}) => {
  if (!flagOn()) return { claimed: false, reason: "disabled" };
  const property = await Property.findById(propertyId).select("+settings.helply.relayKeyEnc");
  if (!property || property.isActive === false) return { claimed: false, reason: "not_found" };
  if (!helply.linkFor(property)) return { claimed: false, reason: "helply_off" };
  if (!wantsSync(property)) return { claimed: false, reason: "sync_off" };
  const status = property.settings.helply.syncStatus;
  if (!manual && (status === "unavailable" || status === "key_rejected")) return { claimed: false, reason: status };

  const claimed = await Property.findOneAndUpdate(
    { _id: propertyId, $or: [{ "settings.helply.syncStatus": { $ne: "syncing" } }, { "settings.helply.syncStartedAt": { $lt: new Date(_internals.now() - STALE_MS) } }] },
    { $set: { "settings.helply.syncStatus": "syncing", "settings.helply.syncStartedAt": new Date(), "settings.helply.syncRerun": false } }
  );
  if (!claimed) {
    // One sync at a time: ask the running one to go round again when it ends.
    await Property.updateOne({ _id: propertyId }, { $set: { "settings.helply.syncRerun": true } });
    return { claimed: false, reason: "busy" };
  }

  const done = (async () => {
    let s = scope;
    for (let round = 0; round < 3; round++) {
      try { await runOnce(propertyId, s); }
      catch (err) {
        console.warn("helply content sync error:", err.message);
        await setState(propertyId, { syncStatus: "failed", syncError: "Sync stopped unexpectedly. It will be tried again on the next sync.", syncStartedAt: null }).catch(() => {});
        return;
      }
      const again = await Property.findOneAndUpdate({ _id: propertyId, "settings.helply.syncRerun": true }, { $set: { "settings.helply.syncRerun": false } }, { projection: { _id: 1 } });
      if (!again) return;
      const cur = await Property.findById(propertyId).select("settings.helply.syncStatus");
      if (cur?.settings?.helply?.syncStatus && ["unavailable", "key_rejected", "failed"].includes(cur.settings.helply.syncStatus)) return;
      await setState(propertyId, { syncStatus: "syncing", syncStartedAt: new Date() });
      s = "all";
    }
  })();
  return { claimed: true, done };
};

/** Fire and forget. No-op (no DB, no network) unless the global flag is on. Returns a promise tests may await. */
const trigger = (propertyId, scope = "all") => {
  if (!flagOn()) return null;
  return Promise.resolve().then(() => start(propertyId, { scope })).then((r) => r?.done).catch((err) => console.warn("helply content sync trigger failed:", err.message));
};

// ── property deleted ─────────────────────────────────────────────────────────
/**
 * Remove this property's synced content from Helply (works even if Helply was switched off meanwhile),
 * retrying with backoff in a bounded background job. Never blocks or fails the deletion. The job lives in
 * memory: a restart during the retry window drops it (open point in the hand-over).
 */
const purgeDeletedProperty = async (propertyId) => {
  try {
    await KnowledgePage.deleteMany({ propertyId });
    if (!flagOn()) return null;
    const p = await Property.findById(propertyId).select("+settings.helply.relayKeyEnc");
    const h = p?.settings?.helply;
    if (!h?.baseUrl || !h.relayKeyEnc) return null;
    if ((h.syncStatus || "idle") === "idle" && !h.syncedAt) return null; // never sent anything
    const relayKey = helply.decrypt(h.relayKeyEnc);
    if (!relayKey) return null;
    const link = { baseUrl: h.baseUrl, relayKey };
    const ctx = { delays: PURGE_DELAYS, deadline: Infinity };
    const r = await call(link, "DELETE", "/v1/relay/knowledge/sources", null, 30000, ctx);
    if (!r.ok && ![401, 404].includes(r.status)) console.warn(`helply content purge gave up (${r.status || r.code})`);
    return r.ok;
  } catch (err) { console.warn("helply content purge error:", err.message); return null; }
};
/** Fire and forget wrapper. */
const purgeOnDelete = (propertyId) => { const p = purgeDeletedProperty(propertyId); return p; };

module.exports = { trigger, start, purgeOnDelete, purgeDeletedProperty, flagOn, wantsSync, _internals, RETRY_DELAYS };
