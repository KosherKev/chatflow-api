const express = require("express");
const router = express.Router();
const { body } = require("express-validator");
const internalController = require("../controllers/internal.controller");
const internalAuth = require("../middleware/internalAuth.middleware");

// All internal routes require the shared-secret header (server-to-server only)
router.use(internalAuth);

// POST /api/v1/internal/federated-token
router.post(
  "/federated-token",
  [body("tenantEmail").isEmail().withMessage("Valid tenantEmail is required")],
  internalController.issueFederatedToken
);

// POST /api/v1/internal/provision-tenant
router.post(
  "/provision-tenant",
  [
    body("email").isEmail().withMessage("Valid email is required"),
    body("name").isString().trim().notEmpty().isLength({ max: 100 }).withMessage("name is required (max 100 characters)"),
  ],
  internalController.provisionTenant
);

module.exports = router;
