/**
 * Low-balance emails for AI reply credits (A6; Kevin: packs only, threshold = 20%
 * of the last purchased pack, plus a notice when credits run out).
 *
 *  low  balance is in (0, 20% of the last pack]; needs a recorded purchase
 *  out  a visitor message found no credit left (that is when the AI actually stopped)
 *
 * Each stage is claimed atomically (`billing.aiNoticeRank`) so concurrent replies
 * send it once; a failed send rolls the claim back so a later reply retries. Any
 * grant resets the rank (aiCredits.adjust). Never throws: callers fire and forget.
 */
const Tenant = require("../models/Tenant");
const emailService = require("./email.service");

const LOW_FRACTION = 0.2;
const RANK = { low: 1, out: 2 };

const lowThreshold = (packSize) => Math.floor((Number(packSize) || 0) * LOW_FRACTION);

const notify = async (tenantId, balance, { sendNotice = emailService.sendAiCreditsNotice } = {}) => {
  try {
    const tenant = await Tenant.findById(tenantId).select("name email isActive billing");
    if (!tenant || !tenant.isActive) return { sent: false };
    let stage = null;
    if (balance <= 0) stage = "out";
    else if (balance <= lowThreshold(tenant.billing?.aiPackSize)) stage = "low";
    if (!stage) return { sent: false };

    const rank = RANK[stage];
    const claimed = await Tenant.findOneAndUpdate(
      { _id: tenantId, "billing.aiNoticeRank": { $lt: rank } },
      { $set: { "billing.aiNoticeRank": rank } },
      { returnDocument: "before" }
    ).select("billing");
    if (!claimed) return { sent: false }; // already sent since the last top-up

    const res = await sendNotice(tenant.email, tenant.name, stage, { balance });
    if (!res?.ok) {
      await Tenant.updateOne(
        { _id: tenantId, "billing.aiNoticeRank": rank },
        { $set: { "billing.aiNoticeRank": claimed.billing?.aiNoticeRank || 0 } }
      );
      return { sent: false, failed: true };
    }
    return { sent: true, stage };
  } catch (err) {
    console.error(`ai credit notice failed for tenant ${tenantId}:`, err.message);
    return { sent: false, failed: true };
  }
};

module.exports = { notify, lowThreshold };
