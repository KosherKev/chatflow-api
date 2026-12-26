/**
 * Scheduled billing jobs (Phase 3.3) — triggered over HTTP by cron-job.org.
 * Both are idempotent and safe to run concurrently/overlapping.
 *
 *  reconcilePayments  poll Conduit for payments that are still pending (this is
 *                     what completes them when no webhook arrives — see
 *                     billing.service.pollPayment), expire abandoned ones, and
 *                     finish any half-applied entitlement.
 *  runExpiry          send renewal reminders and tidy `plan` back to "free"
 *                     once a term + grace has ended. (Enforcement itself never
 *                     depends on this job: entitlement.effectivePlan already
 *                     computes it from planExpiresAt.)
 */
const Payment = require("../models/Payment");
const Tenant = require("../models/Tenant");
const billing = require("./billing.service");
const entitlement = require("./entitlement.service");
const emailService = require("./email.service");

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const ABANDON_UNSENT_MS = 30 * MIN; // `initiated`, never reached Conduit
const ABANDON_PENDING_MS = DAY;      // still `processing` at Conduit after a day

// ─── reconcile ───────────────────────────────────────────────────────────────

const reconcilePayments = async ({
  now = new Date(),
  batch = Number(process.env.RECONCILE_BATCH) || 10,
  budgetMs = Number(process.env.RECONCILE_BUDGET_MS) || 20000,
  concurrency = 5,
} = {}) => {
  const started = Date.now();
  const summary = { checked: 0, completed: 0, failed: 0, stillPending: 0, expired: 0, recovered: 0, errors: 0, remaining: 0 };

  // 1. Never reached Conduit and abandoned → expired (safe: nothing was charged).
  const unsent = await Payment.updateMany(
    { status: "initiated", conduitRef: null, createdAt: { $lt: new Date(now.getTime() - ABANDON_UNSENT_MS) } },
    { $set: { status: "expired", failureReason: "Checkout was never sent to the payment provider" } }
  );
  summary.expired += unsent.modifiedCount || 0;

  // 2. Finish half-applied entitlements (crash between claim and completion).
  const stale = await Payment.find({
    status: "completed", appliedAt: null,
    applyClaimedAt: { $lt: new Date(now.getTime() - billing.CLAIM_STALE_MS) },
  }).limit(batch);
  for (const p of stale) {
    try {
      const r = await billing.applyPayment(p._id);
      if (r.applied) summary.recovered += 1;
    } catch (err) {
      summary.errors += 1;
      console.error(`reconcile: recovering payment ${p._id} failed:`, err.message);
    }
  }

  // 3. Poll Conduit for pending payments, oldest first, within a batch + time budget.
  const pendingQuery = {
    status: { $in: billing.PENDING }, conduitRef: { $ne: null },
    createdAt: { $lt: new Date(now.getTime() - 60 * 1000) }, // give the user's own flow a minute
  };
  const pending = await Payment.find(pendingQuery).sort({ createdAt: 1 }).limit(batch);
  summary.remaining = Math.max(0, (await Payment.countDocuments(pendingQuery)) - pending.length);

  for (let i = 0; i < pending.length; i += concurrency) {
    if (Date.now() - started > budgetMs) { summary.remaining += pending.length - i; break; }
    await Promise.all(pending.slice(i, i + concurrency).map(async (p) => {
      summary.checked += 1;
      try {
        const { payment } = await billing.pollPayment(p);
        if (payment.status === "completed") summary.completed += 1;
        else if (payment.status === "failed") summary.failed += 1;
        else if (now.getTime() - p.createdAt.getTime() > ABANDON_PENDING_MS) {
          // Not final: a late `completed` webhook/poll still applies to an expired row.
          await Payment.updateOne({ _id: p._id, status: { $in: billing.PENDING } },
            { $set: { status: "expired", failureReason: "No confirmation from the payment provider within 24 hours" } });
          summary.expired += 1;
        } else summary.stillPending += 1;
      } catch (err) {
        summary.errors += 1;
      }
    }));
  }
  summary.durationMs = Date.now() - started;
  return summary;
};

// ─── expiry + reminders ──────────────────────────────────────────────────────

const RANK = { none: 0, "7d": 1, "1d": 2, expired: 3, downgraded: 4 };

/** Which notice a tenant is due, from their expiry and the current time. */
const stageFor = (tenant, now) => {
  const expiry = tenant.planExpiresAt.getTime();
  const ends = entitlement.proEndsAt(tenant).getTime();
  const t = now.getTime();
  if (t >= ends) return "downgraded";
  if (t >= expiry) return "expired";
  if (expiry - t <= DAY) return "1d";
  if (expiry - t <= 7 * DAY) return "7d";
  return "none";
};

const runExpiry = async ({ now = new Date(), sendNotice = emailService.sendPlanNotice, limit = 500 } = {}) => {
  const summary = { examined: 0, reminded: { "7d": 0, "1d": 0, expired: 0, downgraded: 0 }, downgraded: 0, emailFailures: 0, errors: 0 };

  const candidates = await Tenant.find({
    plan: "pro", planExpiresAt: { $ne: null, $lt: new Date(now.getTime() + 7 * DAY) }, isActive: true,
  }).select("name email plan planExpiresAt billing").limit(limit);

  for (const tenant of candidates) {
    summary.examined += 1;
    try {
      const stage = stageFor(tenant, now);
      const rank = RANK[stage];
      if (rank === 0) continue;

      // Atomically claim this stage for THIS expiry; only the winner sends.
      const claimed = await Tenant.findOneAndUpdate(
        {
          _id: tenant._id,
          plan: "pro",
          planExpiresAt: tenant.planExpiresAt,
          $or: [{ "billing.reminderForExpiry": { $ne: tenant.planExpiresAt } }, { "billing.reminderRank": { $lt: rank } }],
        },
        { $set: { "billing.reminderForExpiry": tenant.planExpiresAt, "billing.reminderRank": rank } },
        { returnDocument: "before" } // returns the pre-claim doc so a failed send can restore it
      ).select("billing");
      if (!claimed) continue; // already sent (or renewed meanwhile)

      const res = await sendNotice(tenant.email, tenant.name, stage, {
        expiresAt: tenant.planExpiresAt, proEndsAt: entitlement.proEndsAt(tenant),
      });
      if (!res?.ok) {
        summary.emailFailures += 1;
        // Put the claim back so the next run retries; skip the tidy-up too.
        await Tenant.updateOne(
          { _id: tenant._id, "billing.reminderRank": rank },
          { $set: { "billing.reminderRank": claimed.billing?.reminderRank || 0, "billing.reminderForExpiry": claimed.billing?.reminderForExpiry || null } }
        );
        continue;
      }
      summary.reminded[stage] += 1;

      if (stage === "downgraded") {
        const { change } = await entitlement.setTenantPlan({
          tenantId: tenant._id, plan: "free", planExpiresAt: null, source: "expiry-job", actor: "cron",
          reason: `Pro term ended ${tenant.planExpiresAt.toISOString()} and grace period elapsed`,
        });
        if (change) summary.downgraded += 1;
      }
    } catch (err) {
      summary.errors += 1;
      console.error(`expiry: tenant ${tenant._id} failed:`, err.message);
    }
  }
  return summary;
};

module.exports = { reconcilePayments, runExpiry, stageFor, RANK };
