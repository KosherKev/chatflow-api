/**
 * Keyword retrieval (BM25) over one property's chunks (AI plan A1, DECIDE 1).
 * Kept behind retrieve() so embeddings can replace it later without touching
 * callers. Returns [] when nothing is convincingly relevant — the caller then
 * hands off to a human instead of letting the model guess.
 */
const KnowledgeChunk = require("../../models/KnowledgeChunk");
const { tokenize } = require("./tokenize");

const K1 = 1.5;
const B = 0.75;
// A chunk must contain at least a quarter of the query's distinct terms. Real questions carry
// filler ("do you ship to Kumasi and how long does delivery take"), so demanding half rejects
// good matches; the model makes the final relevance call, this only screens out non-overlap.
const MIN_MATCH_FRACTION = 0.25;
const RELATIVE_CUTOFF = 0.4;    // drop results scoring < 40% of the best

const retrieve = async (propertyId, query, { k = 4 } = {}) => {
  const qTerms = [...new Set(tokenize(query))];
  if (!qTerms.length) return [];

  const chunks = await KnowledgeChunk.find({ propertyId }).select("sourceId sourceTitle ord text tokens").lean();
  if (!chunks.length) return [];

  const N = chunks.length;
  const avgdl = chunks.reduce((a, c) => a + c.tokens.length, 0) / N || 1;
  const df = Object.fromEntries(qTerms.map((t) => [t, 0]));
  const tfs = chunks.map((c) => {
    const tf = {};
    for (const t of c.tokens) if (t in df) tf[t] = (tf[t] || 0) + 1;
    for (const t of Object.keys(tf)) df[t] += 1;
    return tf;
  });

  const scored = [];
  chunks.forEach((c, i) => {
    const tf = tfs[i];
    const matched = qTerms.filter((t) => tf[t]).length;
    if (!matched || matched / qTerms.length < MIN_MATCH_FRACTION) return;
    let score = 0;
    for (const t of qTerms) {
      if (!tf[t]) continue;
      const idf = Math.log(1 + (N - df[t] + 0.5) / (df[t] + 0.5));
      score += idf * ((tf[t] * (K1 + 1)) / (tf[t] + K1 * (1 - B + B * (c.tokens.length / avgdl))));
    }
    scored.push({ chunkId: c._id, sourceId: c.sourceId, title: c.sourceTitle, ord: c.ord, text: c.text, score, matched });
  });

  scored.sort((a, b) => b.score - a.score);
  if (!scored.length) return [];
  const cutoff = scored[0].score * RELATIVE_CUTOFF;
  return scored.filter((s) => s.score >= cutoff).slice(0, k);
};

module.exports = { retrieve };
