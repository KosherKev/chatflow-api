const express = require("express");
const router = express.Router();
const { body } = require("express-validator");
const authController = require("../controllers/auth.controller");
const { protect } = require("../middleware/auth.middleware");
const { authLimiter } = require("../middleware/rateLimiter");

// ─── Validation Rules ─────────────────────────────────────────────────────────

const registerValidation = [
  body("name").trim().notEmpty().withMessage("Name is required"),
  body("email").isEmail().normalizeEmail().withMessage("Valid email is required"),
  body("password")
    .isLength({ min: 8 })
    .withMessage("Password must be at least 8 characters"),
];

const loginValidation = [
  body("email").isEmail().normalizeEmail().withMessage("Valid email is required"),
  body("password").notEmpty().withMessage("Password is required"),
];

const forgotPasswordValidation = [
  body("email").isEmail().normalizeEmail().withMessage("Valid email is required"),
];

const resetPasswordValidation = [
  body("token").notEmpty().withMessage("Token is required"),
  body("password")
    .isLength({ min: 8 })
    .withMessage("Password must be at least 8 characters"),
];

const ssoExchangeValidation = [
  body("code").notEmpty().withMessage("code is required"),
];

// ─── Routes ───────────────────────────────────────────────────────────────────

// POST /api/v1/auth/register
router.post("/register", authLimiter, registerValidation, authController.register);

// POST /api/v1/auth/login
router.post("/login", authLimiter, loginValidation, authController.login);

// POST /api/v1/auth/refresh
router.post("/refresh", authController.refresh);

// POST /api/v1/auth/logout  (protected)
router.post("/logout", protect, authController.logout);

// POST /api/v1/auth/forgot-password
router.post("/forgot-password", authLimiter, forgotPasswordValidation, authController.forgotPassword);

// POST /api/v1/auth/reset-password
router.post("/reset-password", authLimiter, resetPasswordValidation, authController.resetPassword);

// POST /api/v1/auth/sso-exchange (public — federated login handoff from Texify)
// Rate-limited alongside the other auth-adjacent routes since it's a code
// (credential-like) exchange endpoint susceptible to guessing.
router.post("/sso-exchange", authLimiter, ssoExchangeValidation, authController.ssoExchange);

module.exports = router;
