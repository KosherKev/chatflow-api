const express = require("express");
const router = express.Router();
const { body } = require("express-validator");
const tenantController = require("../controllers/tenant.controller");
const { protect } = require("../middleware/auth.middleware");

// All tenant routes require authentication
router.use(protect);

// GET /api/v1/tenant
router.get("/", tenantController.getProfile);

// PUT /api/v1/tenant
router.put(
  "/",
  [body("name").optional().trim().notEmpty().withMessage("Name cannot be empty")],
  tenantController.updateProfile
);

// PUT /api/v1/tenant/change-password
router.put(
  "/change-password",
  [
    body("currentPassword").notEmpty().withMessage("Current password is required"),
    body("newPassword")
      .isLength({ min: 8 })
      .withMessage("New password must be at least 8 characters"),
  ],
  tenantController.changePassword
);

// DELETE /api/v1/tenant
router.delete("/", tenantController.deleteAccount);

module.exports = router;
