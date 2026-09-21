/**
 * In-memory token buckets for the public visitor surface.
 *
 * A bucket holds up to `capacity` tokens and refills at `perSecond`; each action
 * takes one. That allows a short burst (a visitor typing a few quick messages)
 * while capping the sustained rate. State is per process: with more than one API
 * instance each enforces its own limit (the DB-backed pieces — notification
 * cooldown, new-conversation creation — are not affected by that).
 *
 * Limits are read from the environment at call time (so they are tunable without
 * a redeploy of code and testable), with defaults sized for real human chat:
 *
 *   VISITOR_MSG_BURST / VISITOR_MSG_PER_MIN        8 / 20   messages per visitor
 *   VISITOR_NEWCONV_BURST / VISITOR_NEWCONV_PER_HOUR  3 / 6  new conversations per visitor
 *   PROPERTY_MSG_BURST / PROPERTY_MSG_PER_MIN     60 / 300  all visitors of one property
 *   SOCKET_EVENT_BURST / SOCKET_EVENT_PER_SEC     30 / 10   typing/presence events per connection
 */
const buckets = new Map(); // key -> { tokens, ts }
const SWEEP_AT = 10000;      // start sweeping once the map is this big
const IDLE_MS = 60 * 60 * 1000;

const num = (name, dflt) => {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : dflt;
};

/**
 * Take one token. @returns {{ok:boolean, retryAfterMs:number}}
 * `now` is injectable for tests.
 */
const take = (key, { capacity, perSecond }, now = Date.now()) => {
  let b = buckets.get(key);
  if (!b) {
    if (buckets.size >= SWEEP_AT) sweep(now);
    b = { tokens: capacity, ts: now };
    buckets.set(key, b);
  } else {
    b.tokens = Math.min(capacity, b.tokens + Math.max(0, now - b.ts) / 1000 * perSecond);
    b.ts = now;
  }
  if (b.tokens >= 1) {
    b.tokens -= 1;
    return { ok: true, retryAfterMs: 0 };
  }
  return { ok: false, retryAfterMs: Math.ceil(((1 - b.tokens) / perSecond) * 1000) };
};

/** Drop buckets that have been idle long enough to be full again (bounded memory). */
const sweep = (now = Date.now()) => {
  for (const [k, b] of buckets) if (now - b.ts > IDLE_MS) buckets.delete(k);
};

const forget = (key) => { buckets.delete(key); };

// ─── named limits ────────────────────────────────────────────────────────────

const visitorMessage = (visitorId) =>
  take(`vm:${visitorId}`, { capacity: num("VISITOR_MSG_BURST", 8), perSecond: num("VISITOR_MSG_PER_MIN", 20) / 60 });

const visitorNewConversation = (visitorId) =>
  take(`vc:${visitorId}`, { capacity: num("VISITOR_NEWCONV_BURST", 3), perSecond: num("VISITOR_NEWCONV_PER_HOUR", 6) / 3600 });

const propertyMessage = (propertyId) =>
  take(`pm:${propertyId}`, { capacity: num("PROPERTY_MSG_BURST", 60), perSecond: num("PROPERTY_MSG_PER_MIN", 300) / 60 });

const socketEvent = (socketId) =>
  take(`se:${socketId}`, { capacity: num("SOCKET_EVENT_BURST", 30), perSecond: num("SOCKET_EVENT_PER_SEC", 10) });

module.exports = {
  take, forget, sweep, visitorMessage, visitorNewConversation, propertyMessage, socketEvent,
  MAX_MESSAGE_CHARS: 5000, // matches Message.content maxlength
  _size: () => buckets.size, _reset: () => buckets.clear(),
};
