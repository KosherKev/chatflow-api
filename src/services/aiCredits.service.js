/**
 * The ONLY writer of Tenant.aiReplyCredits (AI plan A3).
 *
 * Every change is a single atomic conditional $inc (never read-modify-write,
 * the race Texify's SMS credits had to fix) plus one ledger row. A reservation
 * (reason "reply") is refunded at most once: the refund first flips the
 * reservation's `refundedAt` atomically, and only the winner adds the credit back.
 */
const Tenant = require("../models/Tenant");
const AiCreditLedger = require("../models/AiCreditLedger");

const MAX_GRANT = 1000000;

/** Take one credit if the balance allows. @returns {{ok:true, reservationId, balance}|{ok:false}} */
const reserve = async (tenantId, { ref = null } = {}) => {
  const t = await Tenant.findOneAndUpdate(
    { _id: tenantId, aiReplyCredits: { $gte: 1 } },
    { $inc: { aiReplyCredits: -1 } },
    { new: true }
  ).select("aiReplyCredits");
  if (!t) return { ok: false };
  const row = await AiCreditLedger.create({ tenantId, delta: -1, reason: "reply", balanceAfter: t.aiReplyCredits, ref });
  return { ok: true, reservationId: row._id, balance: t.aiReplyCredits };
};

/** Give a reservation's credit back — exactly once. @returns {boolean} whether a refund happened */
const refund = async (tenantId, reservationId, { note = null } = {}) => {
  const claimed = await AiCreditLedger.findOneAndUpdate(
    { _id: reservationId, tenantId, reason: "reply", refundedAt: null },
    { $set: { refundedAt: new Date() } }
  );
  if (!claimed) return false;
  const t = await Tenant.findByIdAndUpdate(tenantId, { $inc: { aiReplyCredits: 1 } }, { new: true }).select("aiReplyCredits");
  await AiCreditLedger.create({
    tenantId, delta: 1, reason: "refund", balanceAfter: t.aiReplyCredits, ref: String(reservationId), note,
  });
  return true;
};

/**
 * Add (or, for a negative amount, remove) credits. Negative adjustments never
 * take the balance below zero. @returns {{ok:boolean, balance?:number}}
 */
const adjust = async (tenantId, amount, { reason, ref = null, actor = null, note = null }) => {
  if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > MAX_GRANT) throw new Error("amount must be a non-zero integer (|n| ≤ 1,000,000)");
  if (!["purchase", "admin"].includes(reason)) throw new Error("invalid reason");
  const filter = amount < 0 ? { _id: tenantId, aiReplyCredits: { $gte: -amount } } : { _id: tenantId };
  const t = await Tenant.findOneAndUpdate(filter, { $inc: { aiReplyCredits: amount } }, { new: true }).select("aiReplyCredits");
  if (!t) return { ok: false };
  await AiCreditLedger.create({ tenantId, delta: amount, reason, balanceAfter: t.aiReplyCredits, ref, actor, note });
  return { ok: true, balance: t.aiReplyCredits };
};

const getBalance = async (tenantId) => (await Tenant.findById(tenantId).select("aiReplyCredits"))?.aiReplyCredits ?? 0;

const recentLedger = (tenantId, limit = 20) =>
  AiCreditLedger.find({ tenantId }).sort({ createdAt: -1 }).limit(limit).select("-__v");

module.exports = { reserve, refund, adjust, getBalance, recentLedger };
