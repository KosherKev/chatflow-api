const mongoose = require("mongoose");

/**
 * One piece of knowledge a property's AI auto-reply may draw on (AI plan A1).
 * `text` = pasted, `file` = an uploaded .txt/.md/.csv, `site` = crawled website
 * (Phase A2). Content itself lives in KnowledgeChunk rows.
 */
const knowledgeSourceSchema = new mongoose.Schema(
  {
    propertyId: { type: mongoose.Schema.Types.ObjectId, ref: "Property", required: true, index: true },
    tenantId: { type: mongoose.Schema.Types.ObjectId, ref: "Tenant", required: true },
    type: { type: String, enum: ["text", "file", "site"], required: true },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    status: { type: String, enum: ["indexing", "ready", "failed"], default: "ready" },
    error: { type: String, default: null },
    charCount: { type: Number, default: 0 },
    chunkCount: { type: Number, default: 0 },
    lastIndexedAt: { type: Date, default: null },
    // Website source only (Phase A2)
    pagesIndexed: { type: Number, default: 0 },
    note: { type: String, default: null },                 // e.g. "stopped at the page limit"
    indexStartedAt: { type: Date, default: null },
    reindexAttempts: { type: [Date], default: [] },        // last 24 h, for rate limiting
    // Text/file sources: the text as sent to Helply (CSV already converted, cut at 100,000 chars). Only read by the content sync.
    syncText: { type: String, default: null, select: false },
    renderUsage: { type: [{ _id: false, at: Date, pages: Number }], default: [] }, // JS-rendered pages, for the per-tenant daily cap
  },
  { timestamps: true }
);

// At most one website source per property.
knowledgeSourceSchema.index({ propertyId: 1, type: 1 }, { unique: true, partialFilterExpression: { type: "site" } });

module.exports = mongoose.model("KnowledgeSource", knowledgeSourceSchema);
