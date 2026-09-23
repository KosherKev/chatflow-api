const express = require("express");
const router = express.Router();
const { body } = require("express-validator");
const internalController = require("../controllers/internal.controller");
const internalAuth = require("../middleware/internalAuth.middleware");
const { authLimiter } = require("../middleware/rateLimiter");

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
    body("password").optional().isString().isLength({ min: 8, max: 72 }).withMessage("password must be 8-72 characters"),
  ],
  internalController.provisionTenant
);

// POST /api/v1/internal/verify-credentials — a password-guessing oracle if
// left unthrottled even behind the shared secret, so it gets the same budget
// as /auth/login rather than the general internal-route traffic.
router.post(
  "/verify-credentials",
  authLimiter,
  [
    body("email").isEmail().withMessage("Valid email is required"),
    body("password").isString().notEmpty().withMessage("password is required"),
  ],
  internalController.verifyCredentials
);

// POST /api/v1/internal/agents-for-tenant
router.post(
  "/agents-for-tenant",
  [body("email").isEmail().withMessage("Valid email is required")],
  internalController.agentsForTenant
);

// POST /api/v1/internal/texify-link-established
router.post(
  "/texify-link-established",
  [body("email").isEmail().withMessage("Valid email is required")],
  internalController.texifyLinkEstablished
);

module.exports = router;
