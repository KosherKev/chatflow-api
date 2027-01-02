const mongoose = require("mongoose");

/**
 * Full text of one crawled page, kept so the Helply content sync never needs a re-crawl.
 * Written in the same swap as the property's KnowledgeChunks (`batch` = index generation).
 * Not read by chat retrieval.
 */
const knowledgePageSchema = new mongoose.Schema({
  propertyId: { type: mongoose.Schema.Types.ObjectId, ref: "Property", required: true, index: true },
  sourceId: { type: mongoose.Schema.Types.ObjectId, ref: "KnowledgeSource", required: true, index: true },
  pageId: { type: String, required: true },   // 'pg_' + 24 hex of sha256(normalised final URL)
  url: { type: String, required: true },
  title: { type: String, default: "" },
  text: { type: String, required: true },
  hash: { type: String, required: true },     // sha256 of title + url + text
  batch: { type: String, default: null },
  createdAt: { type: Date, default: Date.now },
});

module.exports = mongoose.model("KnowledgePage", knowledgePageSchema);
