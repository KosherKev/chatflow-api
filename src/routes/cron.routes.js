const express = require("express");
const router = express.Router();
const { cronAuth } = require("../middleware/cronAuth.middleware");
const billingJobs = require("../services/billingJobs.service");
const inlet = require("../services/inlet.service");
const { success, error } = require("../utils/apiResponse");

router.use(cronAuth);

// Alerts are fire-and-forget (inlet.alert never throws) so they can't eat into
// cron-job.org's request timeout. Fixed dedupeKeys: a job failing every run is
// one inlet event with a count, not one per run.
// (The error itself stays in the server log — health_check_failed's payload has no message field.)
const jobFailed = (checkName, endpoint) =>
  inlet.alert({
    type: "health_check_failed", severity: "high", dedupeKey: `chatflow-${checkName}`,
    payload: { checkName, endpoint, statusCode: 500 },
  });

// POST /api/v1/cron/billing/reconcile — every ~5 min (cron-job.org)
router.post("/billing/reconcile", async (req, res) => {
  try {
    const summary = await billingJobs.reconcilePayments();
    if (summary.errors > 0) {
      // Conduit status polls failing: payments may be stuck in processing.
      inlet.alert({
        type: "error_spike", severity: "high", dedupeKey: "chatflow-conduit-poll",
        payload: {
          errorType: "conduit_poll_failed", service: "billing-reconcile", count: summary.errors,
          windowMinutes: 5, sampleMessage: `${summary.errors} of ${summary.checked} pending payment checks failed`,
        },
      });
    }
    return success(res, summary, "Reconcile complete");
  } catch (err) {
    console.error("reconcile job error:", err);
    jobFailed("billing-reconcile", "/api/v1/cron/billing/reconcile");
    return error(res, "Reconcile failed");
  }
});

// POST /api/v1/cron/billing/expire — hourly is plenty (cron-job.org)
router.post("/billing/expire", async (req, res) => {
  try {
    return success(res, await billingJobs.runExpiry(), "Expiry run complete");
  } catch (err) {
    console.error("expiry job error:", err);
    jobFailed("billing-expire", "/api/v1/cron/billing/expire");
    return error(res, "Expiry run failed");
  }
});

module.exports = router;
