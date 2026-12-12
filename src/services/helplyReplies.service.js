/**
 * Delivers replies written in Helply to ChatFlow visitors (helply docs/CHATFLOW_INTEGRATION.md,
 * "Replies written in Helply"). Helply never calls ChatFlow, so this polls ONE endpoint per
 * Helply-linked property: GET {baseUrl}/v1/relay/replies?since=<cursor>.
 *
 * - Active (a visitor chat is pending/open on the property): every HELPLY_REPLIES_POLL_MS (4 s).
 *   Idle (none open): every HELPLY_REPLIES_IDLE_MS (30 s), so a held reply approved later still lands.
 * - `since` is inclusive: items are de-duplicated by id (unique index Message{conversationId,
 *   helplyReplyId}), so a restart, several Render instances or an overlapping poll store each reply once.
 * - The cursor is persisted on the property (settings.helply.repliesCursor, only moved forward).
 * - A stored reply is an agent-side message, emitted like any other and never sent back to Helply
 *   (this file must never call helply.notifyEvent: that would echo it).
 * - A failed poll is non-fatal: logged once until the next success, retried with a growing delay.
 *   401 switches Helply off for the property, like the relay path.
 */
const mongoose = require("mongoose");
const Property = require("../models/Property");
const Conversation = require("../models/Conversation");
const Message = require("../models/Message");
const helply = require("./helply.service");
const { conversationRoom, tenantRoom } = require("../socket/rooms");

const TIMEOUT_MS = 8000;
const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
const activeMs = () => num(process.env.HELPLY_REPLIES_POLL_MS, 4000);
const idleMs = () => num(process.env.HELPLY_REPLIES_IDLE_MS, 30000);
const MAX_BACKOFF_MS = 60000;

// Per-process, per-property: { nextAt, failures, warned, inFlight }
const state = new Map();

/** Store one reply and tell the rooms. Returns true when it was new. Never calls helply.notifyEvent. */
const handleItem = async (io, property, item) => {
  const id = item && typeof item.id === "string" ? item.id.slice(0, 100) : null;
  const text = item && typeof item.text === "string" ? item.text.trim().slice(0, 5000) : "";
  if (!id || !text || !mongoose.isValidObjectId(item.externalConversationId)) return false;
  const convo = await Conversation.findOne({ _id: item.externalConversationId, propertyId: property._id }).select("tenantId").lean();
  if (!convo) return false; // not a chat of this property (or deleted)
  if (await Message.exists({ conversationId: convo._id, helplyReplyId: id })) return false;
  const isAi = item.role === "ai";
  let msg;
  try {
    msg = await Message.create({
      conversationId: convo._id, tenantId: convo.tenantId, senderId: isAi ? "ai" : "helply", senderType: "agent", type: "text",
      content: text, isRead: false, helplyReplyId: id,
      ...(isAi ? { isAi: true, aiKind: "answer" } : {}),
    });
  } catch (e) {
    if (e && e.code === 11000) return false; // another instance stored it first
    throw e;
  }
  await Conversation.updateOne({ _id: convo._id }, { $inc: { unreadByVisitor: 1 }, $set: { updatedAt: new Date() } });
  if (io) {
    io.to(conversationRoom(String(convo._id))).to(tenantRoom(String(convo.tenantId))).emit("message:new", {
      message: {
        _id: msg._id, conversationId: convo._id, tenantId: convo.tenantId, senderId: msg.senderId, senderType: "agent", type: "text",
        content: text, attachments: [], isRead: false, ...(isAi ? { isAi: true, aiKind: "answer" } : {}),
        createdAt: msg.createdAt, updatedAt: msg.createdAt, agent: null,
      },
      conversationId: convo._id,
      ...(isAi ? { isAi: true } : {}),
    });
  }
  return true;
};

const pollProperty = async (io, propertyId) => {
  const property = await Property.findById(propertyId).select("tenantId settings.helply.enabled settings.helply.baseUrl +settings.helply.relayKeyEnc +settings.helply.repliesCursor");
  const link = helply.linkFor(property);
  if (!link) return { skipped: true };
  const since = property.settings.helply.repliesCursor;
  const r = await helply.getReplies(link, since);
  if (!r.ok) {
    if (r.status === 401) {
      await Property.updateOne({ _id: property._id }, { $set: { "settings.helply.enabled": false } });
      console.error(`helply relay key rejected for property ${property._id} while polling replies; Helply disabled`);
    }
    return { ok: false, status: r.status, error: r.error, code: r.code };
  }
  const data = Array.isArray(r.data?.data) ? r.data.data : [];
  let stored = 0;
  for (const item of data) {
    try { if (await handleItem(io, property, item)) stored += 1; }
    catch (e) { console.error("helply reply not stored:", e.message); return { ok: false, error: "store_failed" }; } // cursor stays: retried next poll
  }
  const cursor = typeof r.data?.cursor === "string" ? r.data.cursor.slice(0, 64) : null;
  if (cursor) await Property.updateOne({ _id: property._id }, { $max: { "settings.helply.repliesCursor": cursor } });
  return { ok: true, stored, received: data.length };
};

/** One pass over every Helply-linked property that is due. Exported for tests. */
const tick = async (io, now = Date.now()) => {
  const props = await Property.find({ "settings.helply.enabled": true, isActive: true }).select("_id").lean();
  const live = new Set(props.map((p) => String(p._id)));
  for (const k of state.keys()) if (!live.has(k)) state.delete(k);
  await Promise.all(props.map(async (p) => {
    const key = String(p._id);
    const st = state.get(key) || { nextAt: 0, failures: 0, warned: false, inFlight: false };
    state.set(key, st);
    if (st.inFlight || now < st.nextAt) return;
    st.inFlight = true;
    try {
      const res = await pollProperty(io, p._id);
      if (res.ok === false) {
        st.failures += 1;
        if (!st.warned) { st.warned = true; console.warn(`helply replies poll failed for property ${p._id}: ${res.status || res.error}${res.code ? ` ${res.code}` : ""}`); }
        st.nextAt = Date.now() + Math.min(MAX_BACKOFF_MS, activeMs() * 2 ** Math.min(st.failures, 5));
      } else {
        st.failures = 0; st.warned = false;
        const open = await Conversation.exists({ propertyId: p._id, status: { $in: ["pending", "open"] } });
        st.nextAt = Date.now() + (open ? activeMs() : idleMs());
      }
    } catch (e) {
      st.failures += 1;
      if (!st.warned) { st.warned = true; console.warn(`helply replies poll error for property ${p._id}: ${e.message}`); }
      st.nextAt = Date.now() + Math.min(MAX_BACKOFF_MS, activeMs() * 2 ** Math.min(st.failures, 5));
    } finally {
      st.inFlight = false;
    }
  }));
};

let timer = null;
/** Start the background poller (server startup). HELPLY_REPLIES_POLL=false switches it off. */
const start = (io) => {
  if (timer || process.env.HELPLY_REPLIES_POLL === "false") return;
  timer = setInterval(() => { tick(io).catch((e) => console.warn("helply replies tick:", e.message)); }, Math.min(activeMs(), 2000));
  timer.unref?.();
};
const stop = () => { if (timer) clearInterval(timer); timer = null; state.clear(); };

module.exports = { start, stop, tick, pollProperty };
