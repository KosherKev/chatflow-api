/**
 * Client for Helply, the AI behind a ChatFlow property (see helply docs/CHATFLOW_INTEGRATION.md).
 * ChatFlow stays the chat channel and human inbox; Helply only ever answers calls made here.
 *
 * The relay key lets this server relay messages, so it is encrypted at rest and never
 * returned to any client (only a short prefix). Nothing here throws into message delivery:
 * callers get { ok:false, ... } and decide.
 */
const crypto = require("crypto");
const Conversation = require("../models/Conversation");
const Property = require("../models/Property");

const MESSAGE_TIMEOUT_MS = 25000;
const CONFIG_TIMEOUT_MS = 8000;
const EVENT_TIMEOUT_MS = 8000;
const GENERIC_FALLBACK = "Thanks for your message! A team member will get back to you as soon as they're online.";

// ── key encryption (AES-256-GCM) ──────────────────────────────────────────────
const encKey = () =>
  crypto.createHash("sha256").update(process.env.HELPLY_ENCRYPTION_KEY || process.env.JWT_REFRESH_SECRET || "").digest();

const encrypt = (plain) => {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", encKey(), iv);
  const body = Buffer.concat([c.update(String(plain), "utf8"), c.final()]);
  return [iv, c.getAuthTag(), body].map((b) => b.toString("base64")).join(".");
};

const decrypt = (blob) => {
  try {
    const [iv, tag, body] = String(blob).split(".").map((s) => Buffer.from(s, "base64"));
    const d = crypto.createDecipheriv("aes-256-gcm", encKey(), iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(body), d.final()]).toString("utf8");
  } catch {
    return null; // wrong secret or corrupted: treat as no key
  }
};

// ── base URL validation (the server will fetch it, so keep it from reaching internal hosts) ─
const PRIVATE_HOST = /^(localhost|.*\.localhost|.*\.internal|.*\.local|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|0\.|\[?::1\]?$|\[?f[cd][0-9a-f]{2}:)/i;
const normalizeBaseUrl = (raw) => {
  let u;
  try { u = new URL(String(raw || "").trim()); } catch { return null; }
  const prod = process.env.NODE_ENV === "production";
  if (u.username || u.password || u.search || u.hash) return null;
  if (u.protocol !== "https:" && !(u.protocol === "http:" && !prod)) return null;
  if (prod && PRIVATE_HOST.test(u.hostname)) return null;
  return u.origin + u.pathname.replace(/\/+$/, "");
};

// ── HTTP ─────────────────────────────────────────────────────────────────────
const call = async (link, method, path, body, timeoutMs) => {
  try {
    const res = await fetch(`${link.baseUrl}${path}`, {
      method,
      headers: { Authorization: `Bearer ${link.relayKey}`, ...(body ? { "Content-Type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
    const json = await res.json().catch(() => null);
    // Helply errors are { error: { code, message } }; `code` is always a string or null.
    const code = [json?.error?.code, json?.code, json?.error].find((v) => typeof v === "string") || null;
    const resetSec = Number(res.headers.get("ratelimit-reset") || res.headers.get("retry-after"));
    return { ok: res.ok, status: res.status, code, data: json, ...(resetSec > 0 ? { retryAfterMs: resetSec * 1000 } : {}) };
  } catch (err) {
    return { ok: false, status: 0, code: "unreachable", error: err.name === "TimeoutError" ? "timeout" : "network" };
  }
};

const getConfig = (link) => call(link, "GET", "/v1/relay/config", null, CONFIG_TIMEOUT_MS);

const relayMessage = (link, payload) => call(link, "POST", "/v1/relay/message", payload, MESSAGE_TIMEOUT_MS);

const REPLIES_TIMEOUT_MS = 8000;
/** Replies written in Helply since `since` (ISO cursor, inclusive; omit on the first run). */
const getReplies = (link, since) =>
  call(link, "GET", `/v1/relay/replies${since ? `?since=${encodeURIComponent(since)}` : ""}`, null, REPLIES_TIMEOUT_MS);

const sendEvent = (link, payload) => call(link, "POST", "/v1/relay/events", payload, EVENT_TIMEOUT_MS);

/** Decrypted link for a property loaded with `+settings.helply.relayKeyEnc`, or null when Helply is off/unusable. */
const linkFor = (property) => {
  const h = property?.settings?.helply;
  if (!h?.enabled || !h.baseUrl || !h.relayKeyEnc) return null;
  const relayKey = decrypt(h.relayKeyEnc);
  return relayKey ? { baseUrl: h.baseUrl, relayKey } : null;
};

/** Safe view of the settings for API responses: never the key. */
const publicSettings = (property) => {
  const h = property?.settings?.helply || {};
  return {
    enabled: !!h.enabled, baseUrl: h.baseUrl || null, hasKey: !!h.relayKeyPrefix, keyPrefix: h.relayKeyPrefix || null,
    syncContent: h.syncContent ?? !!h.enabled, syncStatus: h.syncStatus || "idle", syncedAt: h.syncedAt || null,
    syncedItems: h.syncedItems || 0, syncError: h.syncError || null, syncNote: h.syncNote || null,
  };
};

const deliverEvent = async (conversationId, type, text) => {
  const convo = await Conversation.findById(conversationId).select("propertyId").lean();
  if (!convo) return;
  const property = await Property.findById(convo.propertyId).select("settings.helply.enabled settings.helply.baseUrl +settings.helply.relayKeyEnc");
  const link = linkFor(property);
  if (!link) return;
  const r = await sendEvent(link, { externalConversationId: String(conversationId), type, ...(text ? { text: String(text).slice(0, 2000) } : {}) });
  // 404 = the visitor never went through the relay for this conversation; expected, not an error.
  if (!r.ok && r.status !== 404) console.warn(`helply event ${type} failed: ${r.status || r.error}${r.code ? ` ${r.code}` : ""}`);
};

// Events of one conversation are sent one after another: Helply applies them as they arrive,
// so e.g. an agent_message overtaking conversation_closed would leave the chat in the wrong state.
const eventQueues = new Map();

/**
 * Keep Helply in step with the inbox (guide §5). Fire and forget: returns at once, a failed
 * event never affects ChatFlow and is not retried. Skips quietly when the conversation's
 * property does not use Helply. Call it only for what a person did in ChatFlow, never for
 * messages that came from Helply (that would echo them back).
 */
const notifyEvent = (conversationId, type, text) => {
  const key = String(conversationId);
  const next = (eventQueues.get(key) || Promise.resolve())
    .then(() => deliverEvent(key, type, text))
    .catch((e) => console.warn("helply event error:", e.message))
    .finally(() => { if (eventQueues.get(key) === next) eventQueues.delete(key); });
  eventQueues.set(key, next);
};

/**
 * A person sent a message. `before` is the conversation as it was just before the update that
 * recorded this reply; taken from that atomic update, only one of two racing replies reports
 * the takeover.
 */
const isTakeover = (before) => !!before && (before.status === "pending" || !!before.aiHandled);

module.exports = {
  encrypt, decrypt, normalizeBaseUrl, call, getConfig, relayMessage, getReplies, sendEvent, linkFor, publicSettings, notifyEvent, isTakeover,
  GENERIC_FALLBACK,
};
