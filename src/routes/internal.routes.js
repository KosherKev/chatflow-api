const express = require("express");
const router = express.Router();
const { cronAuth } = require("../middleware/cronAuth.middleware");
const billingJobs = require("../services/billingJobs.service");
const { success, error } = require("../utils/apiResponse");

router.use(cronAuth);

// POST /api/v1/internal/billing/reconcile — every ~5 min (cron-job.org)
router.post("/billing/reconcile", async (req, res) => {
  try {
    return success(res, await billingJobs.reconcilePayments(), "Reconcile complete");
  } catch (err) {
    console.error("reconcile job error:", err);
    return error(res, "Reconcile failed");
  }
});

// POST /api/v1/internal/billing/expire — hourly is plenty (cron-job.org)
router.post("/billing/expire", async (req, res) => {
  try {
    return success(res, await billingJobs.runExpiry(), "Expiry run complete");
  } catch (err) {
    console.error("expiry job error:", err);
    return error(res, "Expiry run failed");
  }
});

module.exports = router;
