const express = require("express");
const router = express.Router();
const { body } = require("express-validator");
const { storedEmail } = require("../utils/email");
const cleanEmail = (v) => storedEmail(v) || v;
const authController = require("../controllers/auth.controller");
const { protect } = require("../middleware/auth.middleware");
const { authLimiter, verifyResendLimiter } = require("../middleware/rateLimiter");

// ─── Validation Rules ─────────────────────────────────────────────────────────

const registerValidation = [
  body("name").trim().notEmpty().withMessage("Name is required"),
  body("email").customSanitizer(cleanEmail).isEmail().withMessage("Valid email is required"),
  body("password")
    .isLength({ min: 8 })
    .withMessage("Password must be at least 8 characters"),
];

const loginValidation = [
  body("email").customSanitizer(cleanEmail).isEmail().withMessage("Valid email is required"),
  body("password").notEmpty().withMessage("Password is required"),
];

const forgotPasswordValidation = [
  body("email").customSanitizer(cleanEmail).isEmail().withMessage("Valid email is required"),
];

const resetPasswordValidation = [
  body("token").notEmpty().withMessage("Token is required"),
  body("password")
    .isLength({ min: 8 })
    .withMessage("Password must be at least 8 characters"),
];

// ─── Routes ───────────────────────────────────────────────────────────────────

// POST /api/v1/auth/register
router.post("/register", authLimiter, registerValidation, authController.register);

// POST /api/v1/auth/login
router.post("/login", authLimiter, loginValidation, authController.login);

// GET /api/v1/auth/verify-email?token=...  (link from the confirmation email; plain HTML page)
router.get("/verify-email", authController.verifyEmail);

// POST /api/v1/auth/resend-verification  (signed in; rate limited, 60 s per account)
router.post("/resend-verification", verifyResendLimiter, protect, authController.resendVerification);

// POST /api/v1/auth/refresh
router.post("/refresh", authController.refresh);

// POST /api/v1/auth/logout  (protected)
router.post("/logout", protect, authController.logout);

// POST /api/v1/auth/forgot-password
router.post("/forgot-password", authLimiter, forgotPasswordValidation, authController.forgotPassword);

// POST /api/v1/auth/reset-password
router.post("/reset-password", authLimiter, resetPasswordValidation, authController.resetPassword);

module.exports = router;
