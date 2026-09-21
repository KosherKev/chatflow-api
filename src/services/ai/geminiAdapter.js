/**
 * Google Gemini adapter for aiReplyService (AI plan A5).
 *
 * Implements the 2-member adapter interface — isConfigured() and
 * generate({ system, userContent, maxOutputTokens, signal }) — over the plain
 * REST API (no SDK dependency). The API key travels ONLY in the
 * `x-goog-api-key` header (never in a URL, so it can't land in access logs) and
 * is redacted from every error message.
 *
 * Provider outcomes are mapped so the orchestrator can do the right thing:
 *   - a blocked/filtered prompt or answer  -> returns the NO_ANSWER sentinel
 *     (visitor gets the fallback message, credit refunded)
 *   - HTTP/network/empty-response failures -> throws GeminiError (credit refunded,
 *     nothing posted)
 */
const { NO_ANSWER } = require("../aiReplyService");

const DEFAULT_BASE_URL = "https://generativelanguage.googleapis.com";
// Chosen after a live comparison (see PROGRESS.md 2026-09-21): fastest (~0.8 s), no hidden "thinking"
// tokens, and — with the hardened prompt + output guard — 0/12 obedience on planted instructions.
// gemini-3.5-flash (non-lite) was unusable here (5–25 s, answers cut off by thinking tokens).
const DEFAULT_MODEL = "gemini-2.5-flash-lite";
const BLOCKING_FINISH = new Set(["SAFETY", "RECITATION", "PROHIBITED_CONTENT", "BLOCKLIST", "SPII", "IMAGE_SAFETY"]);

class GeminiError extends Error {
  constructor(message, { status = null, retryable = false } = {}) {
    super(message);
    this.name = "GeminiError";
    this.status = status;
    this.retryable = retryable;
  }
}

const redact = (text, apiKey) => {
  let out = String(text ?? "");
  if (apiKey) out = out.split(apiKey).join("<redacted>");
  return out.replace(/AIza[0-9A-Za-z_-]{20,}|AQ\.[0-9A-Za-z_-]{20,}/g, "<redacted>").slice(0, 300);
};

/** Cut a token-limit-truncated answer back to its last complete sentence. */
const trimToSentence = (text) => {
  const m = text.match(/^[\s\S]*[.!?…](?=["')\]]*\s|["')\]]*$)/);
  return m ? m[0].trim() : text.trim();
};

const createGeminiAdapter = ({
  apiKey,
  model = DEFAULT_MODEL,
  baseUrl = DEFAULT_BASE_URL,
  fetchImpl = fetch,
  temperature = 0.2,
  thinkingBudget = null, // e.g. 0 to disable "thinking" tokens on 2.5-series models; omitted when null
  retryDelayMs = 600,
} = {}) => ({
  model,
  isConfigured: () => !!apiKey,

  /**
   * One automatic retry for transient failures (429 / 5xx / network). Observed live: Google returns
   * "503 high demand" spikes, and a visitor shouldn't lose their answer to one. Never retries a 4xx
   * (bad key/request) or an aborted request, and stays inside the caller's timeout signal.
   */
  async generate(args) {
    try {
      return await this._generateOnce(args);
    } catch (err) {
      if (!(err instanceof GeminiError) || !err.retryable || args.signal?.aborted) throw err;
      await new Promise((r) => setTimeout(r, retryDelayMs));
      if (args.signal?.aborted) throw err;
      return this._generateOnce(args);
    }
  },

  async _generateOnce({ system, userContent, maxOutputTokens = 300, signal }) {
    const generationConfig = { maxOutputTokens, temperature, topP: 0.9 };
    if (thinkingBudget !== null && thinkingBudget !== undefined) generationConfig.thinkingConfig = { thinkingBudget: Number(thinkingBudget) };

    let res, raw;
    try {
      res = await fetchImpl(`${baseUrl}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: "user", parts: [{ text: userContent }] }],
          generationConfig,
        }),
        signal,
      });
      raw = await res.text();
    } catch (err) {
      if (err?.name === "AbortError") throw new GeminiError("Gemini request aborted", { retryable: true });
      throw new GeminiError(`Gemini request failed: ${redact(err?.cause?.code || err?.message, apiKey)}`, { retryable: true });
    }

    let body;
    try { body = JSON.parse(raw); } catch { body = null; }

    if (!res.ok) {
      const detail = redact(body?.error?.message || raw, apiKey);
      throw new GeminiError(`Gemini HTTP ${res.status}: ${detail}`, { status: res.status, retryable: res.status === 429 || res.status >= 500 });
    }
    if (!body) throw new GeminiError("Gemini returned a non-JSON response", { status: res.status });

    const usage = {
      inputTokens: body.usageMetadata?.promptTokenCount ?? null,
      outputTokens: body.usageMetadata?.candidatesTokenCount ?? null,
      model,
    };

    if (body.promptFeedback?.blockReason) return { text: NO_ANSWER, usage };
    const cand = body.candidates?.[0];
    if (!cand) throw new GeminiError("Gemini returned no candidates", { status: res.status });
    if (BLOCKING_FINISH.has(cand.finishReason)) return { text: NO_ANSWER, usage };

    const text = (cand.content?.parts || []).map((p) => p.text || "").join("").trim();
    if (!text) throw new GeminiError(`Gemini returned an empty answer (finishReason: ${cand.finishReason || "unknown"})`, { status: res.status });
    return { text: cand.finishReason === "MAX_TOKENS" ? trimToSentence(text) : text, usage };
  },
});

/** Install Gemini as the app's provider when GEMINI_API_KEY is set. Never logs the key. */
const installGemini = (env = process.env) => {
  const aiReplyService = require("../aiReplyService");
  const apiKey = (env.GEMINI_API_KEY || "").trim();
  if (!apiKey) return false;
  const budget = env.GEMINI_THINKING_BUDGET;
  const adapter = createGeminiAdapter({
    apiKey,
    model: (env.GEMINI_MODEL || DEFAULT_MODEL).trim(),
    thinkingBudget: budget === undefined || budget === "" ? null : Number(budget),
  });
  aiReplyService.setAdapter(adapter);
  console.log(`AI provider: gemini (${adapter.model})`);
  return true;
};

module.exports = { createGeminiAdapter, installGemini, GeminiError, trimToSentence, DEFAULT_MODEL };
