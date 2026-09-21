const express = require("express");
const { body } = require("express-validator");
const router = express.Router();
const { adminAuth } = require("../middleware/adminAuth.middleware");
const adminController = require("../controllers/admin.controller");

router.use(adminAuth);

// GET /api/v1/admin/tenants?email=  — find a tenant id by email (support)
router.get("/tenants", adminController.findTenants);

// GET /api/v1/admin/tenants/:tenantId/billing — plan state + change history
router.get("/tenants/:tenantId/billing", adminController.getTenantBilling);

// PATCH /api/v1/admin/tenants/:tenantId/plan — manual override (recovery path
// for a failed webhook / "I paid, why am I still Free")
router.patch(
  "/tenants/:tenantId/plan",
  [
    body("plan").isIn(["free", "pro"]).withMessage("plan must be free or pro"),
    body("planExpiresAt").optional({ nullable: true }).isISO8601().withMessage("planExpiresAt must be an ISO date or null"),
    body("reason").trim().notEmpty().withMessage("reason is required").isLength({ max: 500 }),
  ],
  adminController.setTenantPlan
);

// POST /api/v1/admin/tenants/:tenantId/ai-credits — grant/remove AI reply credits (reason required)
router.post("/tenants/:tenantId/ai-credits", adminController.adjustAiCredits);

module.exports = router;
