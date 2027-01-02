/**
 * Turn text into a KnowledgeSource + KnowledgeChunks (AI plan A1). Text only:
 * callers must already have decoded uploads as strict UTF-8.
 */
const KnowledgeSource = require("../../models/KnowledgeSource");
const KnowledgeChunk = require("../../models/KnowledgeChunk");
const KnowledgePage = require("../../models/KnowledgePage");
const { chunkText, csvToText } = require("./chunker");
const { tokenize } = require("./tokenize");

const LIMITS = {
  maxCharsPerSource: 1000000,
  maxSources: 20,
  maxChunks: 500, // per property; keeps in-process BM25 bounded
};

class KnowledgeError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

const removeSource = async (sourceId) => {
  await KnowledgeChunk.deleteMany({ sourceId });
  await KnowledgePage.deleteMany({ sourceId });
  await KnowledgeSource.deleteOne({ _id: sourceId });
};

const addSource = async ({ property, type, title, content, format = "text", replaceExisting = true }) => {
  const text = String(content || "");
  if (!text.trim()) throw new KnowledgeError(400, "EMPTY_CONTENT", "There's no text to add.");
  if (text.length > LIMITS.maxCharsPerSource) {
    throw new KnowledgeError(413, "TOO_LARGE", `That's too large. The limit is ${LIMITS.maxCharsPerSource.toLocaleString()} characters per item.`);
  }
  const chunks = chunkText(text, { format });
  if (!chunks.length) throw new KnowledgeError(400, "EMPTY_CONTENT", "There's no usable text to add.");

  const existing = replaceExisting ? await KnowledgeSource.findOne({ propertyId: property._id, type, title }) : null;
  const others = await KnowledgeSource.countDocuments({ propertyId: property._id, ...(existing ? { _id: { $ne: existing._id } } : {}) });
  if (others >= LIMITS.maxSources) {
    throw new KnowledgeError(422, "SOURCE_LIMIT", `You can add up to ${LIMITS.maxSources} knowledge items per property. Remove one first.`);
  }
  const otherChunks = await KnowledgeChunk.countDocuments({ propertyId: property._id, ...(existing ? { sourceId: { $ne: existing._id } } : {}) });
  if (otherChunks + chunks.length > LIMITS.maxChunks) {
    throw new KnowledgeError(422, "CHUNK_LIMIT", "This property's knowledge base is full. Remove something first, or add less text.");
  }

  // Create the new source + chunks first, swap, then remove the old one, so a
  // failure never leaves the property with a hole in its knowledge.
  const source = await KnowledgeSource.create({
    propertyId: property._id, tenantId: property.tenantId, type, title,
    syncText: (format === "csv" ? csvToText(text.replace(/\r\n?/g, "\n")) : text).slice(0, 100000),
    status: "ready", charCount: text.length, chunkCount: chunks.length, lastIndexedAt: new Date(),
  });
  try {
    await KnowledgeChunk.insertMany(chunks.map((t, i) => ({
      propertyId: property._id, sourceId: source._id, sourceTitle: title, ord: i, text: t, tokens: tokenize(`${title} ${t}`),
    })));
  } catch (err) {
    await removeSource(source._id);
    throw err;
  }
  if (existing) await removeSource(existing._id);
  return source;
};

module.exports = { addSource, removeSource, KnowledgeError, LIMITS };
