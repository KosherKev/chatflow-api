const mongoose = require("mongoose");

/** A retrievable slice of a KnowledgeSource. `tokens` are pre-normalised for BM25. */
const knowledgeChunkSchema = new mongoose.Schema({
  propertyId: { type: mongoose.Schema.Types.ObjectId, ref: "Property", required: true, index: true },
  sourceId: { type: mongoose.Schema.Types.ObjectId, ref: "KnowledgeSource", required: true, index: true },
  sourceTitle: { type: String, required: true },
  ord: { type: Number, required: true },
  text: { type: String, required: true },
  tokens: { type: [String], default: [] },
  batch: { type: String, default: null }, // website re-index generation: new chunks land before old ones are removed
});

module.exports = mongoose.model("KnowledgeChunk", knowledgeChunkSchema);
