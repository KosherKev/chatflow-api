const mongoose = require("mongoose");
const Property = require("../models/Property");
const KnowledgeSource = require("../models/KnowledgeSource");
const ingest = require("../services/knowledge/ingest");
const siteIndexer = require("../services/knowledge/siteIndexer");
const { FetchError } = require("../services/knowledge/safeFetch");
const contentSync = require("../services/helplyContentSync.service");
const helplyService = require("../services/helply.service");
const { retrieve } = require("../services/knowledge/retrieve");
const { success, created, error, badRequest, notFound } = require("../utils/apiResponse");

const resolveTenantId = (req) => (req.tenant?._id || req.agent?.tenantId).toString();

const loadProperty = async (req) => Property.findOne({ _id: req.params.propertyId, tenantId: resolveTenantId(req) });

const fail = (res, err) => {
  if (err instanceof ingest.KnowledgeError) return res.status(err.status).json({ status: "error", code: err.code, message: err.message });
  console.error("knowledge error:", err);
  return error(res);
};

const view = (s) => ({
  _id: s._id, type: s.type, title: s.title, status: s.status, error: s.error, note: s.note, pagesIndexed: s.pagesIndexed,
  charCount: s.charCount, chunkCount: s.chunkCount, lastIndexedAt: s.lastIndexedAt, indexStartedAt: s.indexStartedAt, createdAt: s.createdAt,
});

const list = async (req, res) => {
  try {
    const property = await loadProperty(req);
    if (!property) return notFound(res, "Property not found");
    const sources = await KnowledgeSource.find({ propertyId: property._id }).sort({ createdAt: -1 });
    const hp = await Property.findById(property._id).select("settings.helply");
    const { syncContent, syncStatus, syncedAt, syncedItems, syncError, syncNote } = helplyService.publicSettings(hp);
    return success(res, { sources: sources.map(view), limits: ingest.LIMITS, helplySync: { syncContent, syncStatus, syncedAt, syncedItems, syncError, syncNote } });
  } catch (err) { return fail(res, err); }
};

const addText = async (req, res) => {
  try {
    const property = await loadProperty(req);
    if (!property) return notFound(res, "Property not found");
    const { title, content } = req.body;
    if (typeof title !== "string" || !title.trim()) return badRequest(res, "title is required");
    if (typeof content !== "string") return badRequest(res, "content must be text");
    const source = await ingest.addSource({ property, type: "text", title: title.trim().slice(0, 200), content });
    contentSync.trigger(property._id, "documents");
    return created(res, { source: view(source) }, "Added to knowledge base");
  } catch (err) { return fail(res, err); }
};

const addFile = async (req, res) => {
  try {
    const property = await loadProperty(req);
    if (!property) return notFound(res, "Property not found");
    if (!req.file) return badRequest(res, "A file is required (field name: file)");
    let text;
    try {
      // fatal: true rejects invalid UTF-8, i.e. binaries renamed to .txt
      text = new TextDecoder("utf-8", { fatal: true }).decode(req.file.buffer);
    } catch {
      return res.status(415).json({ status: "error", code: "NOT_TEXT", message: "That file isn't plain UTF-8 text." });
    }
    const name = req.file.originalname.replace(/[^\w.\- ]+/g, "_").slice(0, 200);
    const source = await ingest.addSource({
      property, type: "file", title: name, content: text.replace(/^﻿/, ""),
      format: name.toLowerCase().endsWith(".csv") ? "csv" : "text",
    });
    contentSync.trigger(property._id, "documents");
    return created(res, { source: view(source) }, "Added to knowledge base");
  } catch (err) { return fail(res, err); }
};

const remove = async (req, res) => {
  try {
    const property = await loadProperty(req);
    if (!property) return notFound(res, "Property not found");
    if (!mongoose.isValidObjectId(req.params.sourceId)) return badRequest(res, "Invalid knowledge item id");
    const source = await KnowledgeSource.findOne({ _id: req.params.sourceId, propertyId: property._id });
    if (!source) return notFound(res, "Knowledge item not found");
    await ingest.removeSource(source._id);
    contentSync.trigger(property._id, source.type === "site" ? "pages" : "documents");
    return success(res, {}, "Removed");
  } catch (err) { return fail(res, err); }
};

// Re-index the property's website in the background (202); poll GET / for status.
const reindexSite = async (req, res) => {
  try {
    const property = await loadProperty(req);
    if (!property) return notFound(res, "Property not found");
    const { source } = await siteIndexer.startReindex({ property });
    return res.status(202).json({ status: "success", message: "Indexing started", data: { source: view(source) } });
  } catch (err) {
    if (err instanceof FetchError) return res.status(400).json({ status: "error", code: err.code, message: err.message });
    return fail(res, err);
  }
};

// "Sync now": send the site pages and owner texts/files to Helply in the background (202); poll GET / for status.
const syncHelply = async (req, res) => {
  try {
    const property = await loadProperty(req);
    if (!property) return notFound(res, "Property not found");
    const r = await contentSync.start(property._id, { scope: "all", manual: true });
    const why = {
      disabled: "Content sync to Helply isn't switched on for this server.",
      helply_off: "Turn on Helply for this property first.",
      sync_off: "Content sync is switched off for this property.",
      busy: "A sync is already running. Check back in a minute.",
      not_found: "Property not found",
    };
    if (!r.claimed) return res.status(r.reason === "not_found" ? 404 : 409).json({ status: "error", code: `SYNC_${String(r.reason).toUpperCase()}`, message: why[r.reason] || "Couldn't start the sync." });
    const fresh = await Property.findById(property._id).select("settings.helply");
    const { syncStatus, syncedAt, syncedItems, syncError, syncNote } = helplyService.publicSettings(fresh);
    return res.status(202).json({ status: "success", message: "Sync started", data: { helplySync: { syncStatus, syncedAt, syncedItems, syncError, syncNote } } });
  } catch (err) { return fail(res, err); }
};

// What would the AI find for this question? No model call, no credits.
const search = async (req, res) => {
  try {
    const property = await loadProperty(req);
    if (!property) return notFound(res, "Property not found");
    const query = String(req.body.query || "").slice(0, 500);
    if (!query.trim()) return badRequest(res, "query is required");
    const results = await retrieve(property._id, query, { k: 4 });
    return success(res, { results: results.map((r) => ({ title: r.title, score: Number(r.score.toFixed(3)), text: r.text })) });
  } catch (err) { return fail(res, err); }
};

module.exports = { list, addText, addFile, remove, search, reindexSite, syncHelply };
