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
    { returnDocument: "after" }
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
  const t = await Tenant.findByIdAndUpdate(tenantId, { $inc: { aiReplyCredits: 1 } }, { returnDocument: "after" }).select("aiReplyCredits");
  await AiCreditLedger.create({
    tenantId, delta: 1, reason: "refund", balanceAfter: t.aiReplyCredits, ref: String(reservationId), note,
  });
  return true;
};

/**
 * Add (or, for a negative amount, remove) credits. Negative adjustments never
 * take the balance below zero. A grant re-arms the low-balance emails; a
 * purchase also records the pack size the 20% threshold is derived from.
 *
 * A `purchase` is idempotent per `ref` (the payment id): a repeat returns the
 * original result and grants nothing, so a duplicate webhook or a crash-recovery
 * re-run cannot pay out twice. (A unique partial index on the ledger backs this up.)
 * @returns {{ok:boolean, balance?:number, duplicate?:boolean}}
 */
const adjust = async (tenantId, amount, { reason, ref = null, actor = null, note = null, packSize = null }) => {
  if (!Number.isInteger(amount) || amount === 0 || Math.abs(amount) > MAX_GRANT) throw new Error("amount must be a non-zero integer (|n| ≤ 1,000,000)");
  if (!["purchase", "admin"].includes(reason)) throw new Error("invalid reason");
  if (reason === "purchase") {
    if (amount < 0 || !ref) throw new Error("a purchase must be positive and carry a payment ref");
    const existing = await AiCreditLedger.findOne({ reason: "purchase", ref: String(ref) });
    if (existing) return { ok: true, duplicate: true, balance: existing.balanceAfter };
  }
  const filter = amount < 0 ? { _id: tenantId, aiReplyCredits: { $gte: -amount } } : { _id: tenantId };
  const update = { $inc: { aiReplyCredits: amount } };
  if (amount > 0) {
    update.$set = { "billing.aiNoticeRank": 0, ...(reason === "purchase" && packSize ? { "billing.aiPackSize": packSize } : {}) };
  }
  const t = await Tenant.findOneAndUpdate(filter, update, { returnDocument: "after" }).select("aiReplyCredits");
  if (!t) return { ok: false };
  try {
    await AiCreditLedger.create({ tenantId, delta: amount, reason, balanceAfter: t.aiReplyCredits, ref: ref == null ? null : String(ref), actor, note });
  } catch (err) {
    if (err.code === 11000 && reason === "purchase") {
      // Lost a race with another grant for the same payment: take ours back out.
      await Tenant.updateOne({ _id: tenantId }, { $inc: { aiReplyCredits: -amount } });
      const existing = await AiCreditLedger.findOne({ reason: "purchase", ref: String(ref) });
      return { ok: true, duplicate: true, balance: existing?.balanceAfter };
    }
    throw err;
  }
  return { ok: true, balance: t.aiReplyCredits };
};

const getBalance = async (tenantId) => (await Tenant.findById(tenantId).select("aiReplyCredits"))?.aiReplyCredits ?? 0;

const recentLedger = (tenantId, limit = 20) =>
  AiCreditLedger.find({ tenantId }).sort({ createdAt: -1 }).limit(limit).select("-__v");

module.exports = { reserve, refund, adjust, getBalance, recentLedger };
